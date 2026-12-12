/**
 * Telegram texts for watcher events (Spanish and English), and packing of
 * several events into as few messages as Telegram's size limit allows.
 */

import type { ReadProblemKind } from "./group-reader.js";
import type { WatchEvent } from "./watch-engine.js";

export type WatchLang = "es" | "en";

export interface MessageContext {
  /** Group name or slug shown in messages */
  group: string;
  lang: WatchLang;
  now: Date;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function ago(iso: string | null, now: Date, lang: WatchLang): string {
  if (!iso) return lang === "es" ? "fecha desconocida" : "unknown date";
  const mins = Math.floor((now.getTime() - Date.parse(iso)) / 60000);
  if (mins < 1) return lang === "es" ? "ahora mismo" : "just now";
  if (mins < 60) return lang === "es" ? `hace ${mins} min` : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return lang === "es" ? `hace ${hours} h` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return lang === "es" ? `hace ${days} d` : `${days}d ago`;
}

function day(iso: string | null): string {
  return iso ? iso.slice(0, 10) : "?";
}

function tierLabel(tier: string | null, lang: WatchLang): string {
  if (!tier) return lang === "es" ? "sin dato" : "unknown";
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

function person(name: string, handle: string): string {
  return handle ? `${escapeHtml(name)} (@${escapeHtml(handle)})` : escapeHtml(name);
}

const PROBLEM_TEXT: Record<ReadProblemKind, { es: [string, string]; en: [string, string] }> = {
  no_session: {
    es: ["no hay sesión de Skool guardada en esta máquina", "Corre: skool login"],
    en: ["there is no saved Skool session on this machine", "Run: skool login"],
  },
  session_expired: {
    es: ["la sesión de Skool venció", "Corre en tu Mac: skool login"],
    en: ["the Skool session expired", "Run on your machine: skool login"],
  },
  no_access: {
    es: [
      "esta cuenta no puede ver la lista (no es admin o el grupo no coincide)",
      "Revisa la cuenta con la que hiciste login y el nombre del grupo.",
    ],
    en: [
      "this account cannot see the list (not an admin, or wrong group)",
      "Check which account is logged in and the group slug.",
    ],
  },
  blocked: {
    es: ["Skool bloqueó la lectura (protección anti-bots o límite de peticiones)", "Suele pasar solo. Si sigue, corre: skool watch-doctor"],
    en: ["Skool blocked the request (bot protection or rate limit)", "It usually clears. If not, run: skool watch-doctor"],
  },
  network: {
    es: ["no hay conexión con Skool", "Revisa el internet de la máquina."],
    en: ["cannot reach Skool", "Check the machine's internet connection."],
  },
  http_error: {
    es: ["Skool respondió con un error", "Si sigue, corre: skool watch-doctor"],
    en: ["Skool answered with an error", "If it persists, run: skool watch-doctor"],
  },
  structure_changed: {
    es: ["Skool cambió la página de miembros y ya no se puede leer", "Hay que actualizar skool-cli. Corre: skool watch-doctor"],
    en: ["Skool changed the members page and it can no longer be read", "skool-cli needs an update. Run: skool watch-doctor"],
  },
  pagination: {
    es: ["no se pudo confirmar que la lista se leyó entera", "Las salidas no se evalúan hasta que se arregle. Corre: skool watch-doctor"],
    en: ["could not confirm the whole list was read", "Departures are not evaluated until fixed. Run: skool watch-doctor"],
  },
  count_mismatch: {
    es: ["se leyeron menos miembros de los que Skool dice tener", "Las salidas no se evalúan hasta que cuadre. Corre: skool watch-doctor"],
    en: ["fewer members were read than Skool reports", "Departures are not evaluated until it matches. Run: skool watch-doctor"],
  },
  suspicious: {
    es: ["la lectura no es creíble (lista vacía o desaparecieron demasiados a la vez)", "No se avisó ninguna salida. Si es real, corre: skool watch --once --rebaseline"],
    en: ["the read is not credible (empty list or too many vanished at once)", "No departure was announced. If it is real, run: skool watch --once --rebaseline"],
  },
  pending_unavailable: {
    es: ["no se encuentra la pestaña de solicitudes pendientes", "Skool pudo cambiarla o la cuenta no es admin. Corre: skool watch-doctor"],
    en: ["the pending requests tab was not found", "Skool may have changed it or the account is not an admin. Run: skool watch-doctor"],
  },
};

/** Text for one event, or null for events that are not announced. */
export function formatEvent(event: WatchEvent, ctx: MessageContext): string | null {
  const es = ctx.lang === "es";
  const g = escapeHtml(ctx.group);

  switch (event.type) {
    case "baseline": {
      const pending =
        event.pending === null
          ? ""
          : es
            ? `, ${event.pending} solicitud(es) pendiente(s)`
            : `, ${event.pending} pending request(s)`;
      return es
        ? `👁 <b>Vigía iniciado en ${g}</b>\n${event.members} miembro(s)${pending}.\nDesde ahora aviso de solicitudes, entradas y salidas.`
        : `👁 <b>Watcher started on ${g}</b>\n${event.members} member(s)${pending}.\nRequests, joins and departures will be announced from now on.`;
    }
    case "member_joined": {
      const m = event.member;
      const lines = [
        es ? `🟢 <b>Nuevo miembro en ${g}</b>` : `🟢 <b>New member in ${g}</b>`,
        person(m.name, m.handle),
      ];
      if (m.tier) lines.push(`${es ? "Nivel" : "Tier"}: ${escapeHtml(tierLabel(m.tier, ctx.lang))}`);
      lines.push(`${es ? "Entró" : "Joined"} ${ago(m.joinedAt, ctx.now, ctx.lang)}`);
      if (event.viaPending) lines.push(es ? "Su solicitud fue aprobada." : "Their request was approved.");
      return lines.join("\n");
    }
    case "member_left": {
      const m = event.member;
      const lines = [
        es ? `🔴 <b>Salida en ${g}</b>` : `🔴 <b>Member left ${g}</b>`,
        person(m.name, m.handle),
      ];
      if (m.tier) lines.push(`${es ? "Nivel" : "Tier"}: ${escapeHtml(tierLabel(m.tier, ctx.lang))}`);
      lines.push(
        es
          ? `Miembro desde ${day(m.joinedAt)}. Ya no aparece desde ${ago(event.missingSince, ctx.now, ctx.lang)}.`
          : `Member since ${day(m.joinedAt)}. Missing since ${ago(event.missingSince, ctx.now, ctx.lang)}.`
      );
      return lines.join("\n");
    }
    case "tier_changed": {
      const m = event.member;
      return [
        es ? `🔁 <b>Cambio de nivel en ${g}</b>` : `🔁 <b>Tier change in ${g}</b>`,
        person(m.name, m.handle),
        `${escapeHtml(tierLabel(event.from, ctx.lang))} → ${escapeHtml(tierLabel(event.to, ctx.lang))}`,
      ].join("\n");
    }
    case "pending_new": {
      const p = event.pending;
      const lines = [
        es ? `🟡 <b>Solicitud pendiente en ${g}</b>` : `🟡 <b>Pending request in ${g}</b>`,
        person(p.name, p.handle),
        `${es ? "Pidió entrar" : "Requested"} ${ago(p.requestedAt, ctx.now, ctx.lang)}`,
      ];
      for (const qa of p.answers.slice(0, 6)) {
        lines.push(`<b>${es ? "P" : "Q"}:</b> ${escapeHtml(qa.question.slice(0, 200))}`);
        lines.push(`<b>${es ? "R" : "A"}:</b> ${escapeHtml(qa.answer.slice(0, 400))}`);
      }
      return lines.join("\n");
    }
    case "pending_gone":
      return null;
    case "watch_failing": {
      const [why, fix] = PROBLEM_TEXT[event.problem.kind][ctx.lang];
      const what =
        event.channel === "pending"
          ? es
            ? "las solicitudes pendientes"
            : "the pending requests"
          : es
            ? "la lista de miembros"
            : "the member list";
      const head = es
        ? `⚠️ <b>${event.reminder ? "Sigue sin poder leerse" : "El vigía no puede leer"} ${what} de ${g}</b>`
        : `⚠️ <b>${event.reminder ? "Still cannot read" : "The watcher cannot read"} ${what} of ${g}</b>`;
      return [
        head,
        `${es ? "Motivo" : "Reason"}: ${why}.`,
        es ? `Lecturas fallidas seguidas: ${event.consecutive}.` : `Failed passes in a row: ${event.consecutive}.`,
        fix,
        es
          ? "Mientras tanto no hay avisos de este tipo."
          : "No alerts of this kind until it is fixed.",
      ].join("\n");
    }
    case "watch_recovered": {
      const what =
        event.channel === "pending"
          ? es
            ? "las solicitudes pendientes"
            : "the pending requests"
          : es
            ? "la lista de miembros"
            : "the member list";
      return es
        ? `✅ <b>El vigía volvió a leer ${what} de ${g}</b>`
        : `✅ <b>The watcher can read ${what} of ${g} again</b>`;
    }
    case "session_expiring":
      return es
        ? `⏳ <b>La sesión de Skool vence en ${event.daysLeft} día(s)</b>\nGrupo: ${g}. Vence el ${day(event.expiresAt)}.\nRenuévala antes en tu Mac: skool login`
        : `⏳ <b>The Skool session expires in ${event.daysLeft} day(s)</b>\nGroup: ${g}. Expires ${day(event.expiresAt)}.\nRenew it first: skool login`;
    case "daily_summary": {
      const lines = [
        es ? `📋 <b>Resumen diario de ${g}</b>` : `📋 <b>Daily summary for ${g}</b>`,
        es ? `Miembros: ${event.members}` : `Members: ${event.members}`,
      ];
      if (event.byTier) {
        lines.push(
          Object.entries(event.byTier)
            .sort((a, b) => b[1] - a[1])
            .map(([t, n]) => `${escapeHtml(tierLabel(t === "unknown" ? null : t, ctx.lang))}: ${n}`)
            .join(" · ")
        );
      }
      if (event.pending !== null) {
        lines.push(es ? `Solicitudes pendientes: ${event.pending}` : `Pending requests: ${event.pending}`);
      }
      lines.push(
        event.healthy
          ? es
            ? "Vigía funcionando."
            : "Watcher healthy."
          : es
            ? `⚠️ El vigía está fallando. Última lectura completa: ${ago(event.lastCompleteAt, ctx.now, ctx.lang)}.`
            : `⚠️ The watcher is failing. Last complete read: ${ago(event.lastCompleteAt, ctx.now, ctx.lang)}.`
      );
      return lines.join("\n");
    }
  }
}

/** Telegram refuses messages over 4096 characters; stay well under. */
export const MAX_MESSAGE_LENGTH = 3500;

/** Join event texts into as few messages as fit, never splitting one event. */
export function packMessages(blocks: string[], maxLength = MAX_MESSAGE_LENGTH): string[] {
  const out: string[] = [];
  let current = "";
  for (const raw of blocks) {
    const block = raw.length > maxLength ? `${raw.slice(0, maxLength - 1)}…` : raw;
    if (current && current.length + 2 + block.length > maxLength) {
      out.push(current);
      current = block;
    } else {
      current = current ? `${current}\n\n${block}` : block;
    }
  }
  if (current) out.push(current);
  return out;
}

/** Plain text version of a Telegram HTML message, for console and logs. */
export function stripHtml(text: string): string {
  return text
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
