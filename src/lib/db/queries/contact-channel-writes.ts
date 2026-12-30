import { eq, and } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { assertChannelType, normalizeChannelValue } from "@/lib/db/channel-types";
import {
  createContactChannel,
  deleteContactChannel,
  getContactChannelById,
  listContactChannels,
  resolvePrimaryChannel,
  updateContactChannel,
  type CreateContactChannelInput,
} from "@/lib/db/queries/contact-channels";
import { canReplace, importedFrom, noteOfSameValue } from "@/lib/db/import-notes";
import { pickPrimaryChannel } from "@/lib/db/queries/contact-dto";
import { getContactDtoById } from "@/lib/db/queries/contact-read-model";
import { contactChannels } from "@/lib/db/schema";
import type { ContactChannel } from "@/lib/db/types";

export class ChannelWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelWriteError";
  }
}

export type ChannelInput = {
  id?: string;
  channelType: string;
  value: string;
  label?: string | null;
  isPrimary?: boolean;
  isVerified?: boolean;
  contactIdentityId?: string | null;
  scope?: "shared" | "local_only";
};

function activeChannelInputs(channels: ChannelInput[]): ChannelInput[] {
  return channels.filter((channel) => channel.value?.trim());
}

/** Validate a full channel sync before any mutation. */
export function validateChannelSync(contactId: string, channels: ChannelInput[]): void {
  const active = activeChannelInputs(channels);
  const incomingIds = new Set(
    active.map((channel) => channel.id).filter((id): id is string => Boolean(id)),
  );

  for (const id of incomingIds) {
    const row = getContactChannelById(id);
    if (!row) {
      throw new ChannelWriteError(`Channel not found: ${id}`);
    }
    if (row.contactId !== contactId) {
      throw new ChannelWriteError(`Channel ${id} does not belong to contact ${contactId}`);
    }
  }

  for (const channel of active) {
    if (channel.id) {
      const existing = getContactChannelById(channel.id);
      if (!existing) {
        throw new ChannelWriteError(`Channel not found: ${channel.id}`);
      }
      if (existing.channelType !== channel.channelType) {
        throw new ChannelWriteError("Channel type cannot change");
      }
      continue;
    }

    assertChannelType(channel.channelType);
    normalizeChannelValue(assertChannelType(channel.channelType), channel.value);
  }
}

export function ensureContactChannel(input: CreateContactChannelInput): ContactChannel {
  const channelType = assertChannelType(input.channelType);
  const valueNormalized = normalizeChannelValue(channelType, input.value);

  const existing = db
    .select()
    .from(contactChannels)
    .where(
      and(
        eq(contactChannels.contactId, input.contactId),
        eq(contactChannels.channelType, channelType),
        eq(contactChannels.valueNormalized, valueNormalized),
      ),
    )
    .get();

  if (!existing) {
    return createContactChannel(input);
  }

  const updates: Parameters<typeof updateContactChannel>[1] = {};
  if (input.label !== undefined) updates.label = input.label;
  if (input.isPrimary !== undefined) {
    updates.isPrimary = input.isPrimary;
    updates.source = input.source;
  }
  if (input.isVerified !== undefined) updates.isVerified = input.isVerified;
  if (input.contactIdentityId !== undefined) {
    updates.contactIdentityId = input.contactIdentityId;
  }
  if (input.scope !== undefined) updates.scope = input.scope;

  if (Object.keys(updates).length === 0) {
    return existing;
  }

  return updateContactChannel(existing.id, updates) ?? existing;
}

function updateChannelInPlace(contactId: string, channel: ChannelInput): void {
  if (!channel.id) {
    throw new ChannelWriteError("Channel id is required for in-place update");
  }

  const existing = getContactChannelById(channel.id);
  if (!existing) {
    throw new ChannelWriteError(`Channel not found: ${channel.id}`);
  }
  if (existing.contactId !== contactId) {
    throw new ChannelWriteError(`Channel ${channel.id} does not belong to contact ${contactId}`);
  }
  if (existing.channelType !== channel.channelType) {
    throw new ChannelWriteError("Channel type cannot change");
  }

  updateContactChannel(channel.id, {
    value: channel.value,
    label: channel.label,
    isPrimary: channel.isPrimary,
    isVerified: channel.isVerified,
  });
}

export function applyChannelInputs(
  contactId: string,
  channels: ChannelInput[],
  source: string,
): void {
  for (const channel of channels) {
    if (!channel.value?.trim()) continue;

    if (channel.id) {
      updateChannelInPlace(contactId, channel);
      continue;
    }

    const payload: CreateContactChannelInput = {
      contactId,
      channelType: channel.channelType,
      value: channel.value,
      label: channel.label,
      isPrimary: channel.isPrimary,
      contactIdentityId: channel.contactIdentityId,
      scope: channel.scope,
      source,
    };
    if (channel.isVerified !== undefined) {
      payload.isVerified = channel.isVerified;
    }
    ensureContactChannel(payload);
  }
}

/**
 * Replace the contact's channel set with the provided inputs (full sync). With `keepPrivate`, private
 * channels that the inputs don't name by id stay as they are, also when an input has the same value.
 */
export function syncChannelInputs(
  contactId: string,
  channels: ChannelInput[],
  source: string,
  keepPrivate = false,
): void {
  validateChannelSync(contactId, channels);

  const active = activeChannelInputs(channels);
  const incomingIds = new Set(
    active.map((channel) => channel.id).filter((id): id is string => Boolean(id)),
  );
  const existing = listContactChannels(contactId);
  const isKept = (row: ContactChannel) => keepPrivate && row.scope === "local_only" && !incomingIds.has(row.id);
  const kept = existing.filter(isKept);
  const isNew = (channel: ChannelInput) =>
    Boolean(channel.id) || !kept.some((row) =>
      row.channelType === channel.channelType &&
      row.valueNormalized === normalizeChannelValue(assertChannelType(channel.channelType), channel.value));

  db.transaction(() => {
    for (const row of existing) {
      if (!incomingIds.has(row.id) && !isKept(row)) {
        deleteContactChannel(row.id);
      }
    }

    applyChannelInputs(contactId, active.filter(isNew), source);
  });
}

function removePrimaryChannel(contactId: string, channelType: string): void {
  const primary = resolvePrimaryChannel(contactId, channelType as "email" | "phone");
  if (primary) {
    deleteContactChannel(primary.id);
  }
}

/**
 * Whether a contact has a main address or number. The one that is shown because none is marked counts, and is marked from now
 * on, for whoever brought it.
 */
function hasMain(contactId: string, channelType: "email" | "phone"): boolean {
  if (listContactChannels(contactId).some((channel) => channel.channelType === channelType && channel.isPrimary)) return true;
  const shown = pickPrimaryChannel(getContactDtoById(contactId, { sharedOnly: true })?.channels ?? [], channelType);
  if (shown) updateContactChannel(shown.id, { isPrimary: true, source: shown.source });
  return shown !== undefined;
}

/**
 * An address or a number that an import brings is added. It only becomes the main one when there is none: whether it takes
 * over is decided when all cards are there (`applyCardAddresses`).
 */
function addImported(contactId: string, channelType: "email" | "phone", value: string, source: string): void {
  ensureContactChannel({ contactId, channelType, value, source, ...(hasMain(contactId, channelType) ? {} : { isPrimary: true }) });
}

/** A page where an agent saw the address (`enrich_contact`). */
function hasPage({ metadata }: ContactChannel): boolean {
  try {
    return Boolean((JSON.parse(metadata ?? "{}") as { contactWebResearch?: unknown } | null)?.contactWebResearch);
  } catch {
    return false;
  }
}

/**
 * The main email address or phone number of a contact, after all its cards were written: `values` are the first ones on each
 * card. The main one stays while a card has it, or when neither this source nor a mail scan made it the main one (#561). Otherwise the
 * last of them takes over.
 */
export function applyCardAddresses(contactId: string, channelType: "email" | "phone", values: string[], source: string): void {
  const channels = listContactChannels(contactId).filter((channel) => channel.channelType === channelType);
  const onCards = values.flatMap((value) => {
    const normalized = normalizeChannelValue(channelType, value);
    return channels.filter((channel) => channel.valueNormalized === normalized);
  });
  const main = channels.find((channel) => channel.isPrimary);
  const next = onCards.at(-1);
  if (!main || !next) return;
  if (onCards.includes(main)) {
    const metadata = noteOfSameValue(main, { isPicked: true }, source);
    if (metadata !== main.metadata) db.update(contactChannels).set({ metadata }).where(eq(contactChannels.id, main.id)).run();
  } else if (canReplace(main, importedFrom(source)) && !hasPage(main)) {
    updateContactChannel(next.id, { isPrimary: true, source });
  }
}

export function applyLegacyEmailPhone(
  contactId: string,
  fields: {
    email?: string | null;
    phone?: string | null;
    verifiedEmail?: boolean | number | null;
  },
  source: string,
): void {
  if (fields.email !== undefined) {
    const email = fields.email?.trim() ?? "";
    if (email && importedFrom(source)) {
      addImported(contactId, "email", email, source);
    } else if (email) {
      const payload: CreateContactChannelInput = {
        contactId,
        channelType: "email",
        value: email,
        isPrimary: true,
        source,
      };
      if (fields.verifiedEmail !== undefined) {
        payload.isVerified = Boolean(fields.verifiedEmail);
      }
      ensureContactChannel(payload);
    } else {
      removePrimaryChannel(contactId, "email");
    }
  } else if (fields.verifiedEmail !== undefined) {
    const primary = resolvePrimaryChannel(contactId, "email");
    if (primary) {
      updateContactChannel(primary.id, { isVerified: Boolean(fields.verifiedEmail) });
    }
  }

  if (fields.phone !== undefined) {
    const phone = fields.phone?.trim() ?? "";
    if (phone && importedFrom(source)) {
      addImported(contactId, "phone", phone, source);
    } else if (phone) {
      ensureContactChannel({
        contactId,
        channelType: "phone",
        value: phone,
        isPrimary: true,
        source,
      });
    } else {
      removePrimaryChannel(contactId, "phone");
    }
  }
}
