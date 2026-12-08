import { InlineKeyboard, InputFile } from "grammy";
import { config } from "../app-config.js";
import { logger } from "../infra/logger.js";
import { normalizeBlockReason } from "../domain/blocking.js";
import {
  applyMarkupKop,
  markupForClient,
  markupNote,
  orderHasMarkup,
} from "../domain/markup.js";
import { formatUah, parsePriceInput } from "../domain/pricing.js";
import { findReadyFileByTag } from "../domain/ready-files.js";
import {
  isRemindableStatus,
  lastClientReminderAt,
  lastStatusChangeAt,
  minutesLeft,
  recordReminder,
  remainingCooldownMs,
} from "../domain/reminders.js";
import {
  OrderActionError,
  changeOrderPrice,
  confirmOrderPrice,
  countFreeQueue,
  countWorkerActive,
  getOrderView,
  listClientOrders,
  listFreeQueue,
  listWorkerActive,
  markPaymentPaid,
  transitionOrder,
  type OrderView,
} from "../domain/queue.js";
import { isRole, isStaff, type Role } from "../domain/roles.js";
import {
  paymentMethodLabel,
  paymentStatusLabel,
  statusEmoji,
  statusLabel,
} from "../domain/statuses.js";
import { blockUser, displayName, unblockUser } from "../domain/users.js";
import { currentUser, type BotContext } from "./context.js";
import {
  backToMenuKeyboard,
  blockReasonKeyboard,
  cashConfirmKeyboard,
  clientOrdersKeyboard,
  clientPriceKeyboard,
  holdReasonsKeyboard,
  orderDetailKeyboard,
  rejectReasonsKeyboard,
} from "./keyboards.js";
import { notifyStaff } from "./notify.js";
import { clearState, setState, type ConversationState } from "./state.js";
import { texts } from "./texts.js";
import { editOrReply, replyHtml } from "./utils.js";

/** Захист від подвійного натискання: поки нагадування надсилається, повтор ігноруємо. */
const reminding = new Set<string>();

const HOLD_REASONS: Record<string, string> = {
  broken: texts.holdReasonButton.broken,
  paper: texts.holdReasonButton.paper,
  client: texts.holdReasonButton.client,
};

function roleOf(user: { role: string }): Role {
  return isRole(user.role) ? user.role : "client";
}

function paymentLine(order: {
  paymentMethod: string;
  paymentStatus: string;
  status?: string;
}): string {
  const method = paymentMethodLabel(order.paymentMethod);
  const payment =
    order.paymentStatus === "paid"
      ? method
      : `${method} · ${paymentStatusLabel(order.paymentStatus)}`;
  return order.status === "ON_HOLD" ? `${payment} · ⚠️ пауза` : payment;
}

function parseOrderId(raw: string | undefined): bigint | null {
  if (!raw || !/^\d{1,15}$/.test(raw)) {
    return null;
  }
  return BigInt(raw);
}

export async function showQueue(ctx: BotContext): Promise<void> {
  const user = currentUser(ctx);
  const role = roleOf(user);

  if (!isStaff(role)) {
    await editOrReply(ctx, texts.adminOnly, backToMenuKeyboard());
    return;
  }

  const [free, mine, freeCount, mineCount] = await Promise.all([
    listFreeQueue(20),
    listWorkerActive(user.id),
    countFreeQueue(),
    countWorkerActive(user.id),
  ]);

  const sections: string[] = [];

  if (free.length > 0) {
    sections.push(
      `<b>🆓 Вільні замовлення</b>\n\n` +
        free
          .map((order) =>
            texts.queueItem({
              code: order.code,
              status: order.status,
              pages: order.pagesTotal,
              copies: order.copies,
              amount: formatUah(order.amountKop),
              room: order.locationSnapshot,
              payment: paymentLine(order),
              waiting: formatWaiting(order.createdAt),
            }),
          )
          .join("\n\n"),
    );
  }

  if (mine.length > 0) {
    sections.push(
      `<b>🖨 Мої в роботі</b>\n\n` +
        mine
          .map(
            (order) =>
              texts.queueItem({
                code: order.code,
                status: order.status,
                pages: order.pagesTotal,
                copies: order.copies,
                amount: formatUah(order.amountKop),
                room: order.locationSnapshot,
                payment: paymentLine(order),
                waiting: formatWaiting(order.createdAt),
              }),
          )
          .join("\n\n"),
    );
  }

  if (sections.length === 0) {
    sections.push(texts.queueHowTo);
  }

  const keyboard = new InlineKeyboard();
  for (const order of free) {
    keyboard
      .text(`${statusEmoji(order.status)} ${order.code}`, `q:view:${order.id.toString()}`)
      .row();
  }
  for (const order of mine) {
    keyboard
      .text(`🖨 ${order.code}`, `q:view:${order.id.toString()}`)
      .row();
  }
  keyboard.text("🔄 Оновити", "menu:queue").text("🏠 Меню", "menu:main");

  await editOrReply(
    ctx,
    `${texts.queueHeader(freeCount, mineCount)}\n\n${sections.join("\n\n")}`,
    keyboard,
  );
}

export async function showClientOrders(ctx: BotContext): Promise<void> {
  const user = currentUser(ctx);
  const orders = await listClientOrders(user.id);
  const markup = markupForClient(user);

  if (orders.length === 0) {
    await editOrReply(ctx, texts.ordersEmpty, backToMenuKeyboard());
    return;
  }

  const body = orders
    .map((order) =>
      texts.orderLine({
        code: order.code,
        status: statusLabel(order.status),
        amount: formatUah(order.amountKop),
        pages: order.pagesTotal,
        copies: order.copies,
        markupNote:
          markup && orderHasMarkup(order, markup, config.PRICE_PER_PAGE_KOP)
            ? markupNote(markup)
            : undefined,
      }),
    )
    .join("\n\n");

  await editOrReply(
    ctx,
    `${texts.ordersHeader(orders.length)}\n\n${body}`,
    clientOrdersKeyboard(
      orders.map((order) => ({
        id: order.id.toString(),
        code: order.code,
        status: order.status,
        priceConfirmed: order.priceConfirmed,
      })),
    ),
  );
}

export async function handleQueueCallback(
  ctx: BotContext,
  data: string,
): Promise<void> {
  const user = currentUser(ctx);
  const staff = isStaff(roleOf(user));
  const [prefix, action, rawId, extra] = data.split(":");
  const orderId = parseOrderId(rawId);

  if (!staff) {
    await editOrReply(ctx, texts.adminOnly, backToMenuKeyboard());
    return;
  }
  if (!orderId || !action) {
    await replyHtml(ctx, texts.orderNotFound);
    return;
  }

  if (action === "view") {
    await renderOrder(ctx, orderId);
    return;
  }

  const view = await getOrderView(orderId);
  if (!view) {
    await editOrReply(ctx, texts.orderNotFound, backToMenuKeyboard());
    return;
  }

  try {
    if (action === "take") {
      await transitionOrder({ orderId, to: "IN_PROGRESS", actorId: user.id });
      await notifyClient(ctx, view.client.telegramId, texts.orderTakenClient(view.code));
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "ready") {
      if (!view.priceConfirmed) {
        await replyHtml(
          ctx,
          `Клієнт ще не підтвердив нову ціну. Дочекайтеся підтвердження.`,
        );
        return;
      }
      await transitionOrder({
        orderId,
        to: "READY",
        actorId: user.id,
        requireAcceptedBy: roleOf(user) === "admin" ? undefined : user.id,
      });
      await notifyClient(
        ctx,
        view.client.telegramId,
        texts.orderReadyClient(view.code),
      );

      const updated = await getOrderView(orderId);
      if (
        updated &&
        updated.paymentMethod === "cash" &&
        updated.paymentStatus !== "paid"
      ) {
        await ctx.reply(texts.cashQuestion(formatUah(updated.amountKop)), {
          parse_mode: "HTML",
          reply_markup: cashConfirmKeyboard(orderId.toString()),
        });
      }

      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "cash" || action === "paid") {
      await markPaymentPaid(orderId, user.id);
      await ctx.reply(texts.cashConfirmed, { parse_mode: "HTML" });
      await notifyClient(
        ctx,
        view.client.telegramId,
        texts.paymentConfirmedClient(view.code),
      );
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "price") {
      setPriceState(ctx, orderId);
      await editOrReply(
        ctx,
        texts.pricePrompt(formatUah(view.amountKop)),
        backToMenuKeyboard(),
      );
      return;
    }

    if (action === "reject") {
      await editOrReply(
        ctx,
        texts.rejectReasons,
        rejectReasonsKeyboard(orderId.toString()),
      );
      return;
    }

    if (action === "rejectr" && extra) {
      const reason =
        extra === "color"
          ? texts.rejectReasonButton.color
          : extra === "stale"
            ? texts.rejectReasonButton.stale
            : texts.rejectReasonButton.file;
      await transitionOrder({
        orderId,
        to: "CANCELLED",
        actorId: user.id,
        reason: `відхилено працівником: ${reason}`,
        requireAcceptedBy:
          roleOf(user) === "admin" || view.acceptedById === null
            ? undefined
            : user.id,
      });
      await notifyClient(
        ctx,
        view.client.telegramId,
        extra === "stale"
          ? texts.rejectedClientStale(view.code)
          : texts.rejectedClient({ code: view.code, reason }),
      );
      await ctx.reply(texts.rejectedStaff(view.code, reason), {
        parse_mode: "HTML",
      });
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "block") {
      if (view.client.role !== "client") {
        await replyHtml(ctx, texts.blockStaffImpossible);
        return;
      }
      setBlockState(ctx, orderId);
      await editOrReply(
        ctx,
        texts.blockReasonPrompt(displayName(view.client), view.code),
        blockReasonKeyboard(orderId.toString()),
      );
      return;
    }

    if (action === "unblock") {
      if (view.client.role !== "client") {
        await replyHtml(ctx, texts.blockStaffImpossible);
        return;
      }
      const updated = await unblockUser(view.clientId);
      await ctx.reply(texts.unblockedDone(displayName(updated)), {
        parse_mode: "HTML",
      });
      await notifyClient(ctx, updated.telegramId, texts.unblockedClient);
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "resume") {
      await transitionOrder({
        orderId,
        to: "IN_PROGRESS",
        actorId: user.id,
        requireAcceptedBy: roleOf(user) === "admin" ? undefined : user.id,
      });
      await notifyClient(ctx, view.client.telegramId, texts.orderResumedClient(view.code));
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "hold") {
      await editOrReply(ctx, texts.holdReasons, holdReasonsKeyboard(orderId.toString()));
      return;
    }

    if (action === "holdr" && extra) {
      const reason = HOLD_REASONS[extra] ?? "потребує уточнення";
      await transitionOrder({
        orderId,
        to: "ON_HOLD",
        actorId: user.id,
        reason,
        requireAcceptedBy: roleOf(user) === "admin" ? undefined : user.id,
      });
      await notifyClient(
        ctx,
        view.client.telegramId,
        texts.orderHoldClient({ code: view.code, reason }),
      );
      await ctx.reply(texts.holdSet(reason), { parse_mode: "HTML" });
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "files") {
      await sendOrderFiles(ctx, orderId);
      return;
    }

    await replyHtml(ctx, texts.orderActionNotAllowed);
  } catch (error) {
    if (error instanceof OrderActionError) {
      const message =
        error.code === "not_owner"
          ? texts.orderAlreadyTaken
          : texts.orderActionNotAllowed;
      await replyHtml(ctx, message);
      return;
    }
    logger.error({ err: error, data }, "queue action failed");
    await replyHtml(ctx, texts.orderActionNotAllowed);
  }
}

export async function handleClientOrderCallback(
  ctx: BotContext,
  data: string,
): Promise<void> {
  const user = currentUser(ctx);
  const [, action, rawId] = data.split(":");
  const orderId = parseOrderId(rawId);

  if (!orderId || !action) {
    await replyHtml(ctx, texts.orderNotFound);
    return;
  }

  const view = await getOrderView(orderId);
  if (!view || view.clientId !== user.id) {
    await editOrReply(ctx, texts.orderNotFound, backToMenuKeyboard());
    return;
  }

  if (action === "view") {
    await renderOrder(ctx, orderId);
    return;
  }

  try {
    if (action === "remind") {
      const inFlightKey = user.id.toString();
      if (reminding.has(inFlightKey)) {
        return;
      }
      reminding.add(inFlightKey);

      try {
        if (!isRemindableStatus(view.status)) {
          await replyHtml(
            ctx,
            view.status === "READY" ? texts.remindReady : texts.remindNotActive,
          );
          return;
        }

        if (!view.priceConfirmed) {
          await replyHtml(ctx, texts.remindConfirmPrice);
          return;
        }

        const now = new Date();
        const cooldown = remainingCooldownMs(
          await lastClientReminderAt(user.id),
          now,
        );
        if (cooldown > 0) {
          await replyHtml(ctx, texts.remindTooSoon(minutesLeft(cooldown)));
          return;
        }

        const lastChange = await lastStatusChangeAt(view.id, view.createdAt);

        const sent = await notifyStaff(
          ctx,
          texts.reminderStaff({
            code: view.code,
            status: statusLabel(view.status),
            clientName: displayName(view.client),
            room: view.locationSnapshot,
            pages: view.pagesTotal,
            copies: view.copies,
            amount: formatUah(view.amountKop),
            waiting: formatWaiting(lastChange),
          }),
          new InlineKeyboard().text(
            "📋 Відкрити замовлення",
            `q:view:${view.id.toString()}`,
          ),
        );

        if (!sent) {
          await replyHtml(ctx, texts.remindFailed);
          return;
        }

        await recordReminder(view.id, user.id, view.code);
        await replyHtml(ctx, texts.remindSent);
      } finally {
        reminding.delete(inFlightKey);
      }
      return;
    }

    if (action === "agree") {
      if (view.priceConfirmed) {
        await renderOrder(ctx, orderId);
        return;
      }
      await confirmOrderPrice(orderId, user.id);
      await ctx.reply(texts.priceAgreedClient(view.code), { parse_mode: "HTML" });
      await notifyStaff(
        ctx,
        texts.priceAgreedStaff({
          code: view.code,
          amount: formatUah(view.amountKop),
        }),
      );
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "decline") {
      if (view.priceConfirmed) {
        await renderOrder(ctx, orderId);
        return;
      }
      await transitionOrder({
        orderId,
        to: "CANCELLED",
        actorId: user.id,
        reason: "клієнт не погодився з ціною",
      });
      await ctx.reply(texts.priceDeclinedClient(view.code), { parse_mode: "HTML" });
      await notifyStaff(ctx, texts.priceDeclinedStaff(view.code));
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "paid") {
      if (view.paymentMethod !== "card_transfer" || view.paymentStatus === "paid") {
        await replyHtml(ctx, texts.orderActionNotAllowed);
        return;
      }
      await ctx.reply(texts.paymentRequestedClient, { parse_mode: "HTML" });
      await notifyStaff(
        ctx,
        texts.paymentRequestedStaff({
          code: view.code,
          amount: formatUah(view.amountKop),
        }),
      );
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "cancel") {
      if (view.status !== "QUEUED") {
        await replyHtml(ctx, texts.orderActionNotAllowed);
        return;
      }
      await transitionOrder({
        orderId,
        to: "CANCELLED",
        actorId: user.id,
        reason: "скасовано клієнтом",
      });
      await ctx.reply(
        texts.orderCancelledClient({ code: view.code, reason: "скасовано клієнтом" }),
        { parse_mode: "HTML" },
      );
      await renderOrder(ctx, orderId);
      return;
    }

    if (action === "close") {
      if (view.status !== "READY") {
        await replyHtml(ctx, texts.orderActionNotAllowed);
        return;
      }
      await transitionOrder({ orderId, to: "CLOSED", actorId: user.id });
      await ctx.reply(texts.orderClosedClient(view.code), { parse_mode: "HTML" });
      await renderOrder(ctx, orderId);
      return;
    }

    await replyHtml(ctx, texts.orderActionNotAllowed);
  } catch (error) {
    if (error instanceof OrderActionError) {
      await replyHtml(ctx, texts.orderActionNotAllowed);
      return;
    }
    logger.error({ err: error, data }, "client order action failed");
    await replyHtml(ctx, texts.orderActionNotAllowed);
  }
}

export async function handleStaffPriceText(
  ctx: BotContext,
  state: ConversationState,
): Promise<void> {
  const user = currentUser(ctx);
  const key = stateKey(ctx);

  if (!isStaff(roleOf(user))) {
    clearState(key);
    await replyHtml(ctx, texts.adminOnly, backToMenuKeyboard());
    return;
  }

  const orderId = parseOrderId(state.staffAction?.orderId);
  if (!orderId) {
    clearState(key);
    await editOrReply(ctx, texts.orderNotFound, backToMenuKeyboard());
    return;
  }

  const parsed = parsePriceInput(ctx.message?.text ?? "");
  if (!parsed) {
    await ctx.reply(texts.priceInvalid, { parse_mode: "HTML" });
    return;
  }

  const view = await getOrderView(orderId);
  if (!view) {
    clearState(key);
    await editOrReply(ctx, texts.orderNotFound, backToMenuKeyboard());
    return;
  }

  try {
    const markup = markupForClient(view.client);
    const finalAmountKop = markup
      ? applyMarkupKop(parsed.amountKop, markup)
      : parsed.amountKop;

    await changeOrderPrice({
      orderId,
      amountKop: finalAmountKop,
      reason: parsed.reason,
      actorId: user.id,
    });
    clearState(key);

    const amount = formatUah(finalAmountKop);
    const note = markup ? markupNote(markup) : undefined;
    await ctx.reply(
      texts.priceChangedStaff({
        code: view.code,
        amount,
        reason: parsed.reason,
        markupNote: note,
      }),
      { parse_mode: "HTML" },
    );
    await notifyClient(
      ctx,
      view.client.telegramId,
      texts.priceChangedClient({
        code: view.code,
        amount,
        reason: parsed.reason,
        markupNote: note,
      }),
      clientPriceKeyboard(orderId.toString()),
    );
    await renderOrder(ctx, orderId);
  } catch (error) {
    if (error instanceof OrderActionError) {
      clearState(key);
      await replyHtml(ctx, texts.orderActionNotAllowed);
      return;
    }
    logger.error({ err: error }, "price change failed");
    clearState(key);
    await replyHtml(ctx, texts.orderActionNotAllowed);
  }
}

export async function handleBlockReasonText(
  ctx: BotContext,
  state: ConversationState,
): Promise<void> {
  const user = currentUser(ctx);
  const key = stateKey(ctx);

  if (!isStaff(roleOf(user))) {
    clearState(key);
    await replyHtml(ctx, texts.adminOnly, backToMenuKeyboard());
    return;
  }

  const orderId = parseOrderId(state.staffAction?.orderId);
  if (!orderId) {
    clearState(key);
    await editOrReply(ctx, texts.orderNotFound, backToMenuKeyboard());
    return;
  }

  const reason = normalizeBlockReason(ctx.message?.text ?? "");
  if (!reason) {
    await ctx.reply(texts.blockReasonInvalid, { parse_mode: "HTML" });
    return;
  }

  const view = await getOrderView(orderId);
  if (!view) {
    clearState(key);
    await editOrReply(ctx, texts.orderNotFound, backToMenuKeyboard());
    return;
  }

  if (view.client.role !== "client") {
    clearState(key);
    await replyHtml(ctx, texts.blockStaffImpossible, backToMenuKeyboard());
    return;
  }

  try {
    const blocked = await blockUser(view.clientId, reason);
    clearState(key);
    await ctx.reply(
      texts.blockedDone({
        name: displayName(blocked),
        code: view.code,
        reason,
      }),
      { parse_mode: "HTML" },
    );
    await notifyClient(ctx, blocked.telegramId, texts.blockedClient(reason));
    await renderOrder(ctx, orderId);
  } catch (error) {
    logger.error({ err: error, orderId: orderId.toString() }, "block failed");
    clearState(key);
    await replyHtml(ctx, texts.orderActionNotAllowed);
  }
}

function stateKey(ctx: BotContext): string {
  return String(ctx.from?.id ?? "unknown");
}

function setPriceState(ctx: BotContext, orderId: bigint): void {
  setState(stateKey(ctx), {
    step: "staff_price",
    draft: {},
    staffAction: { orderId: orderId.toString() },
  });
}

function setBlockState(ctx: BotContext, orderId: bigint): void {
  setState(stateKey(ctx), {
    step: "staff_block",
    draft: {},
    staffAction: { orderId: orderId.toString() },
  });
}

async function renderOrder(ctx: BotContext, orderId: bigint): Promise<void> {
  const user = currentUser(ctx);
  const staff = isStaff(roleOf(user));
  const order = await getOrderView(orderId);

  if (!order || (!staff && order.clientId !== user.id)) {
    await editOrReply(ctx, texts.orderNotFound, backToMenuKeyboard());
    return;
  }

  const isMine = order.acceptedById === user.id;
  const markup = markupForClient(order.client);
  const appliedMarkup =
    markup && orderHasMarkup(order, markup, config.PRICE_PER_PAGE_KOP)
      ? markup
      : null;
  const keyboard = orderDetailKeyboard({
    orderId: order.id.toString(),
    code: order.code,
    isStaff: staff,
    isMine,
    isOwner: order.clientId === user.id,
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    priceConfirmed: order.priceConfirmed,
    clientRole: order.client.role,
    clientBlocked: order.client.isBlocked,
  });

  await editOrReply(
    ctx,
    texts.orderDetail({
      code: order.code,
      status: statusLabel(order.status),
      statusIcon: statusEmoji(order.status),
      paymentMethod: paymentMethodLabel(order.paymentMethod),
      paymentStatus: paymentStatusLabel(order.paymentStatus),
      pages: order.pagesTotal,
      pagesExact: order.pagesExact,
      copies: order.copies,
      amount: formatUah(order.amountKop),
      markupNote: appliedMarkup ? markupNote(appliedMarkup) : undefined,
      priceConfirmed: order.priceConfirmed,
      room: order.locationSnapshot,
      phone: staff ? order.phoneSnapshot : null,
      comment: order.comment ?? undefined,
      clientName: staff ? displayName(order.client) : undefined,
      clientBlocked: staff ? order.client.isBlocked : undefined,
      holdReason: order.holdReason ?? undefined,
      files: order.files,
      createdAt: order.createdAt,
      hint: orderHint(order, staff),
    }),
    keyboard,
  );
}

function orderHint(order: OrderView, staff: boolean): string | undefined {
  if (staff) {
    if (order.status === "QUEUED") {
      return "Натисніть «✅ Взяти в роботу», щоб почати друк.";
    }
    if (order.status === "IN_PROGRESS") {
      return order.priceConfirmed
        ? "Коли надрукуєте — натисніть «✅ Готово»."
        : "Ціну змінено — дочекайтеся підтвердження клієнтом.";
    }
    if (order.status === "ON_HOLD") {
      return "Натисніть «▶️ Продовжити», коли проблема зникне.";
    }
    if (order.status === "READY") {
      if (order.paymentMethod === "cash" && order.paymentStatus !== "paid") {
        return "Віддайте замовлення та натисніть «💵 Готівку отримано».";
      }
      if (order.paymentStatus === "pending_review") {
        return "Перевірте оплату та натисніть «💳 Оплату підтверджено».";
      }
      return "Замовлення готове — чекайте клієнта.";
    }
    return order.status === "CLOSED" ? "Замовлення видано." : undefined;
  }

  if (order.status === "QUEUED") {
    return order.priceConfirmed
      ? "Замовлення в черзі. Ми напишемо, коли візьмемо його в роботу."
      : "Підтвердіть нову ціну кнопками нижче.";
  }
  if (order.status === "IN_PROGRESS") {
    return order.priceConfirmed
      ? "Друкуємо. Ми напишемо, коли замовлення буде готове."
      : "Працівник перерахував ціну — підтвердіть її кнопками нижче.";
  }
  if (order.status === "READY") {
    return "Заберіть замовлення і натисніть «✅ Забрав».";
  }
  if (order.status === "ON_HOLD") {
    return "Замовлення на паузі — працівник зв'яжеться з вами.";
  }
  return order.status === "CLOSED" ? "Дякуємо! Замовлення видано." : undefined;
}

async function sendOrderFiles(ctx: BotContext, orderId: bigint): Promise<void> {
  const order = await getOrderView(orderId);
  if (!order || !ctx.chat) {
    return;
  }

  let sent = 0;
  for (const file of order.files) {
    try {
      const ready = findReadyFileByTag(file.telegramFileId);
      await ctx.api.sendDocument(
        ctx.chat.id,
        ready
          ? new InputFile(ready.path, ready.fileName)
          : file.telegramFileId,
        { caption: file.fileName },
      );
      sent += 1;
    } catch (error) {
      logger.warn({ err: error, orderId: orderId.toString() }, "file resend failed");
    }
  }

  if (sent === 0) {
    await replyHtml(ctx, texts.orderFilesUnavailable);
  }
}

async function notifyClient(
  ctx: BotContext,
  telegramId: bigint,
  text: string,
  keyboard?: InlineKeyboard,
): Promise<void> {
  // Від'ємні ID — службові тіньові користувачі: реальна людина не має отримати нічого.
  if (telegramId < 0n) {
    return;
  }

  try {
    await ctx.api.sendMessage(telegramId.toString(), text, {
      parse_mode: "HTML",
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
  } catch (error) {
    logger.warn(
      { err: error, telegramId: telegramId.toString() },
      "client notification failed",
    );
  }
}

function formatWaiting(createdAt: Date): string {
  const minutes = Math.max(0, Math.floor((Date.now() - createdAt.getTime()) / 60000));
  if (minutes < 60) {
    return `${minutes} хв`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours} год`;
}
