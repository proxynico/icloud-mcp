import {
  ProviderError,
  array,
  basic,
  boolean,
  defineApp,
  defineProvider,
  mutation,
  number,
  object,
  plain,
  query,
  router,
  secrets,
  string,
  type MutationContext,
  type QueryContext,
} from "apps";
import { always } from "apps/operations/approval";
import {
  createEvent,
  deleteEvent,
  getEvent,
  getEvents,
  listCalendars,
  updateEvent,
} from "./src/calendar.ts";
import {
  createContact,
  deleteContact,
  getContact,
  listContacts,
  updateContact,
  type CreateContactInput,
} from "./src/contacts.ts";
import { CALDAV_ROOT, DavHttpError, discoverHomeSetUrl, type DavClientOptions } from "./src/dav.ts";
import type { LabeledValue } from "./src/vcard.ts";

const CALDAV_NS = "urn:ietf:params:xml:ns:caldav";

const icloud = defineProvider({
  name: "iCloud",
  hosts: ["caldav.icloud.com", "contacts.icloud.com", "*.icloud.com"],
  auth: {
    appPassword: secrets({
      label: "Apple ID & App-Specific Password",
      fields: object({
        appleId: plain(string({ minLength: 1, description: "Your Apple ID email address." })),
        appPassword: string({
          minLength: 1,
          description:
            "An app-specific password generated at account.apple.com -> Sign-In and Security -> App-Specific Passwords.",
        }),
      }),
      request: ({ appleId, appPassword }) => basic(appleId, appPassword),
    }),
  },
  async health({ account, fetch, signal }) {
    try {
      await discoverHomeSetUrl(
        { fetch, authHeaders: account.headers(), signal },
        CALDAV_ROOT,
        "calendar-home-set",
        CALDAV_NS,
      );
      return {
        accountInfo: {
          email: account.fields.appleId,
          displayName: account.fields.appleId,
        },
      };
    } catch (err) {
      if (err instanceof DavHttpError && (err.status === 401 || err.status === 403)) {
        throw new ProviderError({
          reason: err.status === 401 ? "unauthorized" : "forbidden",
          status: err.status,
        });
      }
      throw err;
    }
  },
});

const requirements = {
  app: {
    accounts: { icloud },
  },
};

type AppQueryContext = QueryContext<typeof requirements>;
type AppMutationContext = MutationContext<typeof requirements>;

function toDavClient(ctx: AppQueryContext | AppMutationContext): DavClientOptions {
  return {
    fetch: ctx.fetch,
    authHeaders: ctx.app.accounts.icloud.headers(),
    signal: ctx.signal,
  };
}

function toLabeledValues(
  items: readonly { readonly label?: string | undefined; readonly value: string }[] | undefined,
): readonly LabeledValue[] | undefined {
  if (items === undefined) return undefined;
  return items.map((item) => (item.label !== undefined ? { label: item.label, value: item.value } : { value: item.value }));
}

function toContactFields(input: {
  readonly givenName?: string | undefined;
  readonly familyName?: string | undefined;
  readonly organization?: string | undefined;
  readonly jobTitle?: string | undefined;
  readonly birthday?: string | undefined;
  readonly note?: string | undefined;
  readonly phones?: readonly { readonly label?: string | undefined; readonly value: string }[] | undefined;
  readonly emails?: readonly { readonly label?: string | undefined; readonly value: string }[] | undefined;
  readonly urls?: readonly { readonly label?: string | undefined; readonly value: string }[] | undefined;
}): CreateContactInput {
  const phones = toLabeledValues(input.phones);
  const emails = toLabeledValues(input.emails);
  const urls = toLabeledValues(input.urls);
  return {
    ...(input.givenName !== undefined ? { givenName: input.givenName } : {}),
    ...(input.familyName !== undefined ? { familyName: input.familyName } : {}),
    ...(input.organization !== undefined ? { organization: input.organization } : {}),
    ...(input.jobTitle !== undefined ? { jobTitle: input.jobTitle } : {}),
    ...(input.birthday !== undefined ? { birthday: input.birthday } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(phones !== undefined ? { phones } : {}),
    ...(emails !== undefined ? { emails } : {}),
    ...(urls !== undefined ? { urls } : {}),
  };
}

const LabeledValueInput = object({
  label: string({ description: "Label such as mobile, work, or home." }).optional(),
  value: string({ minLength: 1, description: "Phone number, email address, or URL." }),
});

const calendarRouter = router<AppQueryContext, AppMutationContext>(
  {
    listCalendars: query(
      {
        description: "List all iCloud calendars with their IDs, names, colors, and descriptions.",
        input: object({}),
      },
      async (ctx) => ({ calendars: await listCalendars(toDavClient(ctx)) }),
    ),
    getEvents: query(
      {
        description: "Get iCloud calendar events in a date or ISO-8601 range, with recurring events expanded.",
        input: object({
          from: string({ minLength: 1, description: "Range start as YYYY-MM-DD or ISO-8601 timestamp." }),
          to: string({ minLength: 1, description: "Range end as YYYY-MM-DD or ISO-8601 timestamp." }),
          calendarId: string({ description: "Optional calendar ID or display name to filter to." }).optional(),
          query: string({ description: "Optional text filter matched against title, location, notes, and attendees." }).optional(),
        }),
      },
      async (ctx, input) => ({
        events: await getEvents(toDavClient(ctx), {
          from: input.from,
          to: input.to,
          ...(input.calendarId !== undefined ? { calendarId: input.calendarId } : {}),
          ...(input.query !== undefined ? { query: input.query } : {}),
        }),
      }),
    ),
    getEvent: query(
      {
        description: "Get full details for a single iCloud calendar event by calendar ID/name and UID.",
        input: object({
          calendarId: string({ minLength: 1, description: "Calendar ID or display name." }),
          uid: string({ minLength: 1, description: "Event UID returned by getEvents." }),
        }),
      },
      async (ctx, input) => ({ event: await getEvent(toDavClient(ctx), input) }),
    ),
    createEvent: mutation(
      {
        description: "Create a new event in an iCloud calendar.",
        approval: always(),
        input: object({
          calendarId: string({ minLength: 1, description: "Target calendar ID or display name." }),
          summary: string({ minLength: 1, description: "Event title." }),
          start: string({ minLength: 1, description: "Start date (YYYY-MM-DD for all-day) or ISO-8601 timestamp." }),
          end: string({ description: "End date (exclusive YYYY-MM-DD for all-day) or ISO-8601 timestamp." }).optional(),
          allDay: boolean({ description: "True for an all-day event." }).default(false),
          timeZone: string({ description: "Optional IANA time zone when start/end omit an offset, e.g. Asia/Hong_Kong." }).optional(),
          location: string({ description: "Event location." }).optional(),
          description: string({ description: "Event notes or agenda." }).optional(),
          url: string({ description: "Optional meeting or reference URL." }).optional(),
        }),
      },
      async (ctx, input) =>
        createEvent(toDavClient(ctx), {
          calendarId: input.calendarId,
          summary: input.summary,
          start: input.start,
          allDay: input.allDay,
          ...(input.end !== undefined ? { end: input.end } : {}),
          ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
          ...(input.location !== undefined ? { location: input.location } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.url !== undefined ? { url: input.url } : {}),
        }),
    ),
    updateEvent: mutation(
      {
        description: "Update fields on an existing iCloud calendar event by calendar ID/name and UID.",
        approval: always(),
        input: object({
          calendarId: string({ minLength: 1, description: "Calendar ID or display name." }),
          uid: string({ minLength: 1, description: "Event UID to update." }),
          summary: string({ description: "New title." }).optional(),
          start: string({ description: "New start date or ISO-8601 timestamp." }).optional(),
          end: string({ description: "New end date or ISO-8601 timestamp." }).optional(),
          allDay: boolean({ description: "Switch between all-day and timed." }).optional(),
          timeZone: string({ description: "Optional IANA time zone for floating start/end." }).optional(),
          location: string({ description: "New location (empty string clears)." }).optional(),
          description: string({ description: "New notes (empty string clears)." }).optional(),
          status: string({ description: "Event status: CONFIRMED, TENTATIVE, or CANCELLED." }).optional(),
          url: string({ description: "New URL (empty string clears)." }).optional(),
        }),
      },
      async (ctx, input) =>
        updateEvent(toDavClient(ctx), {
          calendarId: input.calendarId,
          uid: input.uid,
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.start !== undefined ? { start: input.start } : {}),
          ...(input.end !== undefined ? { end: input.end } : {}),
          ...(input.allDay !== undefined ? { allDay: input.allDay } : {}),
          ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
          ...(input.location !== undefined ? { location: input.location } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.url !== undefined ? { url: input.url } : {}),
        }),
    ),
    deleteEvent: mutation(
      {
        description: "Delete an iCloud calendar event by calendar ID/name and UID.",
        approval: always(),
        input: object({
          calendarId: string({ minLength: 1, description: "Calendar ID or display name." }),
          uid: string({ minLength: 1, description: "Event UID to delete." }),
        }),
      },
      async (ctx, input) => deleteEvent(toDavClient(ctx), input),
    ),
  },
  {
    title: "iCloud Calendar",
    description: "Read and manage iCloud calendars and events over CalDAV.",
    instructions: "Call listCalendars first when the target calendar name or ID is unknown. All writes require approval.",
  },
);

const contactsRouter = router<AppQueryContext, AppMutationContext>(
  {
    list: query(
      {
        description: "List or search iCloud contacts across name, organization, phone, email, and address.",
        input: object({
          query: string({ description: "Optional search query (every word must match)." }).optional(),
          limit: number({ description: "Max contacts to return (1-200, default 50)." }).optional(),
          offset: number({ description: "Pagination offset (default 0)." }).optional(),
        }),
      },
      async (ctx, input) =>
        listContacts(toDavClient(ctx), {
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
        }),
    ),
    get: query(
      {
        description: "Get full details for a single iCloud contact by ID.",
        input: object({
          id: string({ minLength: 1, description: "Contact UID returned by list." }),
        }),
      },
      async (ctx, input) => ({ contact: await getContact(toDavClient(ctx), input) }),
    ),
    create: mutation(
      {
        description: "Create a new contact in iCloud Contacts.",
        approval: always(),
        input: object({
          givenName: string({ description: "First name." }).optional(),
          familyName: string({ description: "Last name." }).optional(),
          organization: string({ description: "Company or organization name." }).optional(),
          jobTitle: string({ description: "Job title." }).optional(),
          birthday: string({ description: "Birthday as YYYY-MM-DD." }).optional(),
          note: string({ description: "Notes." }).optional(),
          phones: array(LabeledValueInput).optional(),
          emails: array(LabeledValueInput).optional(),
          urls: array(LabeledValueInput).optional(),
        }),
      },
      async (ctx, input) => createContact(toDavClient(ctx), toContactFields(input)),
    ),
    update: mutation(
      {
        description: "Update fields on an existing iCloud contact by ID while preserving untouched fields.",
        approval: always(),
        input: object({
          id: string({ minLength: 1, description: "Contact UID to update." }),
          givenName: string({ description: "New first name." }).optional(),
          familyName: string({ description: "New last name." }).optional(),
          organization: string({ description: "New company (empty string clears)." }).optional(),
          jobTitle: string({ description: "New job title (empty string clears)." }).optional(),
          birthday: string({ description: "New birthday YYYY-MM-DD (empty string clears)." }).optional(),
          note: string({ description: "New note (empty string clears)." }).optional(),
          phones: array(LabeledValueInput).optional(),
          emails: array(LabeledValueInput).optional(),
          urls: array(LabeledValueInput).optional(),
        }),
      },
      async (ctx, input) => updateContact(toDavClient(ctx), { id: input.id, ...toContactFields(input) }),
    ),
    delete: mutation(
      {
        description: "Delete an iCloud contact by ID.",
        approval: always(),
        input: object({
          id: string({ minLength: 1, description: "Contact UID to delete." }),
        }),
      },
      async (ctx, input) => deleteContact(toDavClient(ctx), input),
    ),
  },
  {
    title: "iCloud Contacts",
    description: "Search and manage iCloud Contacts over CardDAV.",
    instructions: "Search with list before creating a contact to avoid duplicates. All writes require approval.",
  },
);

export default defineApp(requirements, {
  tools: router(
    {
      calendar: calendarRouter,
      contacts: contactsRouter,
    },
    {
      title: "iCloud",
      description: "iCloud Calendar (CalDAV) and Contacts (CardDAV) over HTTPS.",
    },
  ),
});
