import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import CalendarDays from "lucide-react-native/dist/esm/icons/calendar-days.js";
import Check from "lucide-react-native/dist/esm/icons/check.js";
import Clock3 from "lucide-react-native/dist/esm/icons/clock-3.js";
import Download from "lucide-react-native/dist/esm/icons/download.js";
import Edit3 from "lucide-react-native/dist/esm/icons/pen-line.js";
import ExternalLink from "lucide-react-native/dist/esm/icons/external-link.js";
import FileText from "lucide-react-native/dist/esm/icons/file-text.js";
import Globe2 from "lucide-react-native/dist/esm/icons/earth.js";
import Link2 from "lucide-react-native/dist/esm/icons/link-2.js";
import MailIcon from "lucide-react-native/dist/esm/icons/mail.js";
import Reply from "lucide-react-native/dist/esm/icons/reply.js";
import RotateCw from "lucide-react-native/dist/esm/icons/rotate-cw.js";
import Save from "lucide-react-native/dist/esm/icons/save.js";
import Send from "lucide-react-native/dist/esm/icons/send.js";
import ShieldCheck from "lucide-react-native/dist/esm/icons/shield-check.js";
import Trash2 from "lucide-react-native/dist/esm/icons/trash-2.js";
import X from "lucide-react-native/dist/esm/icons/x.js";
import { useEffect, useState } from "react";
import { ActivityIndicator, Image, Linking, Platform, ScrollView, Text, View } from "react-native";
import {
  type ActionProposal,
  type Artifact,
  type BrowserSession,
  type CalendarEvent,
  type EmailDraft,
  type EventDraft,
  emailDraftSchema,
  eventDraftSchema,
  type Mail,
  type ProposalInput,
  type Site,
  type SiteDiff,
} from "../../../packages/domain/src";
import { DelegateSheet, NotificationsSheet, TaskDetail } from "./agent-ui";
import BrowserConsole from "./BrowserConsole";
import { browserAddress, browserSite } from "./browser-address";
import { ComputerSheet } from "./computer";
import DateTimeEditor from "./DateTimeEditor";
import { localDateTime, zonedInstant } from "./date-time";
import PdfReader from "./PdfReader";
import { PairPhoneSheet } from "./pair-phone";
import {
  Button,
  Card,
  CheckRow,
  Chip,
  colors,
  dateLabel,
  Empty,
  ErrorNotice,
  Field,
  LinkRow,
  resultSummary,
  SectionHeading,
  Sheet,
  s,
  timeLabel,
} from "./ui";
import { type Detail, useWorkspace } from "./workspace";
export function Details({ detail }: { detail: Detail }) {
  const { close, navigate } = useWorkspace();
  if (detail.type === "computer") return <ComputerSheet />;
  if (detail.type === "pair-phone") return <PairPhoneSheet onClose={close} />;
  if (detail.type === "task") return <TaskDetail taskId={detail.taskId} />;
  if (detail.type === "delegate") return <DelegateSheet />;
  if (detail.type === "notifications") return <NotificationsSheet />;
  if (detail.type === "mail") return <MailDetail mail={detail.mail} />;
  if (detail.type === "email") return <EmailEditor draft={detail.draft} />;
  if (detail.type === "event")
    return <EventEditor event={detail.event} draft={detail.draft} neighbors={detail.neighbors} />;
  if (detail.type === "file") return <FileDetail file={detail.file} />;
  if (detail.type === "site") return <SiteDetail siteId={detail.siteId} />;
  if (detail.type === "review") return <ReviewDetail initial={detail.action} />;
  if (detail.type === "browser") return <BrowserDetail initial={detail.browser} />;
  return (
    <Sheet title="Your workspace" subtitle="A little room for everything." onClose={close}>
      {[
        { section: "mail" as const, title: "Mail", icon: MailIcon },
        { section: "calendar" as const, title: "Calendar", icon: CalendarDays },
        { section: "browser" as const, title: "Browser", icon: Globe2 },
        { section: "files" as const, title: "Files", icon: FileText },
        { section: "activity" as const, title: "Activity", icon: Clock3 },
        { section: "connections" as const, title: "Connections", icon: ShieldCheck },
      ].map((item) => (
        <LinkRow
          key={item.section}
          title={item.title}
          icon={item.icon}
          onPress={() => {
            navigate(item.section);
            close();
          }}
        />
      ))}
    </Sheet>
  );
}
function MailDetail({ mail: m }: { mail: Mail }) {
  const { workspace: w, api, refresh, open, close } = useWorkspace();
  const [error, setError] = useState("");
  const [importing, setImporting] = useState("");
  async function importAttachment(reference: string) {
    setError("");
    setImporting(reference);
    try {
      const file = await api.request<Artifact>("/api/mail/import-attachment", { reference });
      await refresh();
      open({ type: "file", file });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting("");
    }
  }
  const [thread, setThread] = useState<Mail[]>([m]);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void api
      .request<Mail[]>(`/api/mail/threads/${encodeURIComponent(m.threadId)}`)
      .then((items) => {
        if (active) setThread(items.sort((a, b) => a.date.localeCompare(b.date)));
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, m.threadId, retry]);
  return (
    <Sheet
      title={m.subject}
      subtitle={`${thread.length} message${thread.length === 1 ? "" : "s"} in this conversation`}
      onClose={close}
    >
      {loading && (
        <View style={[s.row, { gap: 10, paddingBottom: 20 }]}>
          <ActivityIndicator color={colors.blueDark} />
          <Text style={s.muted}>Loading the conversation…</Text>
        </View>
      )}
      {thread.map((message) => (
        <Card key={message.id} style={{ marginBottom: 16 }}>
          <View style={s.between}>
            <View style={{ gap: 4, flex: 1 }}>
              <Text style={s.heading}>{message.sender}</Text>
              <Text style={s.small}>{message.from}</Text>
              <Text style={s.small}>To: {message.to.join(", ")}</Text>
            </View>
            <Text style={s.small}>
              {dateLabel(message.date)} · {timeLabel(message.date)}
            </Text>
          </View>
          <View style={s.divider} />
          <Text selectable style={[s.text, { lineHeight: 25 }]}>
            {message.body}
          </Text>
          {message.attachments.map((id) => {
            const file = w.files.find((f) => f.id === id);
            return file ? (
              <LinkRow
                key={id}
                title={file.name}
                detail={`${file.pageCount} pages · PDF attachment`}
                icon={FileText}
                onPress={() => open({ type: "file", file })}
              />
            ) : (
              <Button
                key={id}
                busy={importing === id}
                icon={FileText}
                onPress={() => void importAttachment(id)}
              >
                {decodeURIComponent(id.split(":").slice(2).join(":")) || "Open attachment"}
              </Button>
            );
          })}
        </Card>
      ))}
      <ErrorNotice error={error} />
      {!!error && <Button onPress={() => setRetry(retry + 1)}>Reload conversation</Button>}
      <Button
        primary
        icon={Reply}
        style={{ alignSelf: "flex-start" }}
        onPress={() =>
          open({
            type: "email",
            draft: {
              to: [m.from],
              subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`,
              body: "",
              cc: [],
              bcc: [],
              attachmentIds: [],
              threadId: m.threadId,
              replyToMessageId: m.id,
            },
          })
        }
      >
        Write a reply
      </Button>
    </Sheet>
  );
}
function EmailEditor({ draft }: { draft?: Partial<EmailDraft> & { id?: string } }) {
  const { workspace: w, api, refresh, open, close, notify } = useWorkspace();
  const [to, setTo] = useState(draft?.to?.join(", ") || "");
  const [cc, setCc] = useState(draft?.cc?.join(", ") || "");
  const [bcc, setBcc] = useState(draft?.bcc?.join(", ") || "");
  const [subject, setSubject] = useState(draft?.subject || "");
  const [body, setBody] = useState(draft?.body || "");
  const [attachments, setAttachments] = useState(draft?.attachmentIds || []);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  function emails(value: string) {
    return value
      .split(/[,;\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  async function save(review: boolean) {
    setBusy(review ? "review" : "draft");
    setError("");
    try {
      const parsed = emailDraftSchema.safeParse({
        to: emails(to),
        cc: emails(cc),
        bcc: emails(bcc),
        subject,
        body,
        attachmentIds: attachments,
        threadId: draft?.threadId,
        replyToMessageId: draft?.replyToMessageId,
      });
      if (!parsed.success)
        throw new Error(
          parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n"),
        );
      if (review) {
        const action = await api.request<ActionProposal>("/api/actions", {
          kind: "email.send",
          data: parsed.data,
        });
        await refresh();
        open({ type: "review", action });
      } else {
        await api.request("/api/drafts", {
          ...parsed.data,
          ...(draft?.id ? { id: draft.id } : {}),
        });
        await refresh();
        notify("Draft saved in HyperCode.");
        close();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }
  return (
    <Sheet
      title={draft?.threadId ? "Write a reply" : "A new message"}
      subtitle={`From ${w.profile.email} · saved privately in HyperCode`}
      onClose={close}
    >
      <Field
        label="To"
        value={to}
        onChangeText={setTo}
        placeholder="person@example.com"
        autoCapitalize="none"
        keyboardType="email-address"
      />
      <View style={{ flexDirection: "row", gap: 16 }}>
        <View style={{ flex: 1 }}>
          <Field
            label="Cc"
            value={cc}
            onChangeText={setCc}
            placeholder="Optional"
            autoCapitalize="none"
          />
        </View>
        <View style={{ flex: 1 }}>
          <Field
            label="Bcc"
            value={bcc}
            onChangeText={setBcc}
            placeholder="Optional"
            autoCapitalize="none"
          />
        </View>
      </View>
      <Field
        label="Subject"
        value={subject}
        onChangeText={setSubject}
        placeholder="What’s on your mind?"
      />
      <Field
        label="Message"
        value={body}
        onChangeText={setBody}
        multiline
        placeholder="Start your message…"
        style={{ minHeight: 210 }}
      />
      {w.files.length > 0 && (
        <Card style={{ padding: 16, marginBottom: 18 }}>
          <Text style={[s.heading, { fontSize: 13, marginBottom: 5 }]}>Attachments</Text>
          {w.files.map((f) => (
            <CheckRow
              key={f.id}
              checked={attachments.includes(f.id)}
              label={`${f.name} · ${Math.max(1, Math.round(f.size / 1024))} KB`}
              onPress={() =>
                setAttachments(
                  attachments.includes(f.id)
                    ? attachments.filter((id) => id !== f.id)
                    : [...attachments, f.id],
                )
              }
            />
          ))}
        </Card>
      )}
      <ErrorNotice error={error} />
      <View style={[s.row, { gap: 10, flexWrap: "wrap" }]}>
        <Button
          primary
          icon={ShieldCheck}
          busy={busy === "review"}
          disabled={!!busy}
          onPress={() => void save(true)}
        >
          Review email
        </Button>
        <Button
          icon={Save}
          busy={busy === "draft"}
          disabled={!!busy}
          onPress={() => void save(false)}
        >
          Save draft
        </Button>
      </View>
      <Text style={[s.small, { marginTop: 13 }]}>
        You’ll review the exact recipients, message, and attachments before anything is sent.
      </Text>
    </Sheet>
  );
}
function EventEditor({
  event: e,
  draft,
  neighbors,
}: {
  event?: CalendarEvent;
  draft?: EventDraft;
  neighbors?: CalendarEvent[];
}) {
  const seed = e || draft;
  const { workspace: w, api, open, close, refresh } = useWorkspace();
  const initialStart = new Date();
  initialStart.setMinutes(0, 0, 0);
  initialStart.setHours(initialStart.getHours() + 1);
  const [title, setTitle] = useState(seed?.title || "");
  const [start, setStart] = useState(seed?.start || initialStart.toISOString());
  const [end, setEnd] = useState(
    seed?.end || new Date(initialStart.getTime() + 3600000).toISOString(),
  );
  const [allDay, setAllDay] = useState(seed?.allDay || false);
  const [zone, setZone] = useState(
    seed?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [location, setLocation] = useState(seed?.location || "");
  const [description, setDescription] = useState(seed?.description || "");
  const [attendees, setAttendees] = useState(seed?.attendees.join(", ") || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const conflicts = (neighbors || w.events).filter(
    (item) =>
      item.id !== e?.id &&
      Date.parse(start) < Date.parse(item.end) &&
      Date.parse(end) > Date.parse(item.start),
  );
  async function propose(remove = false) {
    setBusy(true);
    setError("");
    try {
      let data: ProposalInput;
      if (remove && e) {
        data = {
          kind: "calendar.delete",
          data: { eventId: e.id, calendarId: e.calendarId, title: e.title },
        };
      } else {
        const parsed = eventDraftSchema.safeParse({
          calendarId: e?.calendarId || draft?.calendarId || "primary",
          title,
          start,
          end,
          allDay,
          timeZone: zone,
          location,
          description,
          attendees: attendees
            .split(/[,;\n]/)
            .map((a) => a.trim())
            .filter(Boolean),
        });
        if (!parsed.success)
          throw new Error(
            parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n"),
          );
        data = e
          ? { kind: "calendar.update", data: { ...parsed.data, eventId: e.id } }
          : { kind: "calendar.create", data: parsed.data };
      }
      const action = await api.request<ActionProposal>("/api/actions", data);
      await refresh();
      open({ type: "review", action });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Sheet
      title={e ? "Make a little time" : "Something to look forward to"}
      subtitle={
        e ? "Edit this event, then review your changes." : "Create an event in your calendar."
      }
      onClose={close}
    >
      <Field
        label="Event title"
        value={title}
        onChangeText={setTitle}
        placeholder="What are you making time for?"
      />
      <CheckRow
        label="All-day event"
        checked={allDay}
        onPress={() => {
          try {
            if (!allDay) {
              const local = localDateTime(start, zone);
              const endDay = new Date(`${local.date}T12:00:00Z`);
              endDay.setUTCDate(endDay.getUTCDate() + 1);
              setStart(local.date);
              setEnd(endDay.toISOString().slice(0, 10));
            } else {
              setStart(zonedInstant(start, "09:00", zone));
              setEnd(zonedInstant(start, "10:00", zone));
            }
            setAllDay(!allDay);
            setError("");
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
          }
        }}
      />
      <DateTimeEditor
        label="Starts"
        value={start}
        onChange={setStart}
        timeZone={zone}
        allDay={allDay}
      />
      <DateTimeEditor label="Ends" value={end} onChange={setEnd} timeZone={zone} allDay={allDay} />
      {allDay && (
        <Text style={[s.small, { marginBottom: 15 }]}>
          The end date is the day after the last day of your event.
        </Text>
      )}
      <Field
        label="Time zone"
        value={zone}
        onChangeText={setZone}
        placeholder="America/Los_Angeles"
      />
      <Field
        label="Location or meeting link"
        value={location}
        onChangeText={setLocation}
        placeholder="Optional"
      />
      <Field
        label="Attendees"
        value={attendees}
        onChangeText={setAttendees}
        placeholder="Email addresses, separated by commas"
      />
      <Field
        label="Notes"
        value={description}
        onChangeText={setDescription}
        multiline
        placeholder="Anything else to keep in mind?"
      />
      {!!conflicts.length && (
        <Card style={{ backgroundColor: colors.orange, padding: 16, marginBottom: 16 }}>
          <Text style={s.heading}>This time overlaps</Text>
          {conflicts.map((c) => (
            <Text key={c.id} style={s.muted}>
              {c.title} · {timeLabel(c.start, c.timeZone)}–{timeLabel(c.end, c.timeZone)}
            </Text>
          ))}
        </Card>
      )}
      <ErrorNotice error={error} />
      <View style={[s.row, { gap: 10, flexWrap: "wrap" }]}>
        <Button primary icon={ShieldCheck} busy={busy} onPress={() => void propose()}>
          Review {e ? "changes" : "event"}
        </Button>
        {e && (
          <Button icon={Trash2} disabled={busy} danger onPress={() => void propose(true)}>
            Review deletion
          </Button>
        )}
      </View>
    </Sheet>
  );
}
function ReviewDetail({ initial }: { initial: ActionProposal }) {
  const { workspace: w, api, refresh, close, open } = useWorkspace();
  const [local, setLocal] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const action =
    local.status !== initial.status ? local : w.actions.find((a) => a.id === initial.id) || local;
  const d = action.data;
  const pending = action.status === "awaiting_review";
  async function decide(decision: "approve" | "deny") {
    setBusy(true);
    setError("");
    try {
      const result = await api.request<ActionProposal>(`/api/actions/${action.id}/decide`, {
        decision,
        hash: action.hash,
      });
      setLocal(result);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function edit() {
    setBusy(true);
    setError("");
    try {
      let next: Detail;
      if (action.kind === "email.send")
        next = { type: "email", draft: emailDraftSchema.parse(action.data) };
      else {
        const draft = eventDraftSchema.parse(action.data);
        if (action.kind === "calendar.update") {
          const eventId = action.data.eventId;
          if (typeof eventId !== "string" || !eventId)
            throw new Error("The event reference is missing. Open the event in Calendar again.");
          next = { type: "event", event: { ...draft, id: eventId } };
        } else next = { type: "event", draft };
      }
      await api.request(`/api/actions/${action.id}/decide`, {
        decision: "deny",
        hash: action.hash,
      });
      await refresh();
      open(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const email = action.kind === "email.send";
  return (
    <Sheet
      title={pending ? "One last look" : action.title}
      subtitle={
        w.mode === "sample"
          ? "This action stays in your local workspace."
          : "Review this exact action before it changes your connected account."
      }
      onClose={close}
    >
      <View style={[s.row, { gap: 13, marginBottom: 21 }]}>
        <View style={[s.iconBox, { backgroundColor: colors.lavender }]}>
          <ShieldCheck size={22} color={colors.text} />
        </View>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={s.heading}>{action.title}</Text>
          <Text style={s.small}>{action.kind.replace(".", " · ")}</Text>
        </View>
        <Chip tint={pending ? colors.lavender : colors.green}>
          {action.status.replace(/_/g, " ")}
        </Chip>
      </View>
      <Card style={{ gap: 13 }}>
        <ReviewLine label="Account" value={action.account || w.profile.email} />
        {email ? (
          <>
            <ReviewLine label="To" value={arrayText(d.to)} />
            <ReviewLine label="Cc" value={arrayText(d.cc) || "None"} />
            <ReviewLine label="Bcc" value={arrayText(d.bcc) || "None"} />
            <ReviewLine label="Subject" value={String(d.subject || "")} />
            <View style={s.divider} />
            <Text selectable style={[s.text, { lineHeight: 25 }]}>
              {String(d.body || "")}
            </Text>
            <View style={s.divider} />
            <Text style={s.label}>Attachments</Text>
            {Array.isArray(d.attachmentIds) && d.attachmentIds.length ? (
              d.attachmentIds.map((id) => {
                const file = w.files.find((f) => f.id === id);
                return (
                  <Text key={String(id)} style={s.text}>
                    {file?.name || String(id)} · version {String(id).slice(-8)}
                  </Text>
                );
              })
            ) : (
              <Text style={s.muted}>No attachments</Text>
            )}
          </>
        ) : (
          <>
            <ReviewLine label="Event" value={String(d.title || "")} />
            {action.kind !== "calendar.delete" && (
              <>
                <ReviewLine
                  label="Starts"
                  value={
                    d.allDay
                      ? String(d.start || "")
                      : `${dateLabel(String(d.start || ""), { year: "numeric", month: "short", day: "numeric", timeZone: String(d.timeZone || "UTC") })} · ${timeLabel(String(d.start || ""), String(d.timeZone || "UTC"))}`
                  }
                />
                <ReviewLine
                  label="Ends"
                  value={
                    d.allDay
                      ? `${String(d.end || "")} (exclusive)`
                      : `${dateLabel(String(d.end || ""), { year: "numeric", month: "short", day: "numeric", timeZone: String(d.timeZone || "UTC") })} · ${timeLabel(String(d.end || ""), String(d.timeZone || "UTC"))}`
                  }
                />
                <ReviewLine label="Time zone" value={String(d.timeZone || "")} />
                <ReviewLine label="All day" value={d.allDay ? "Yes" : "No"} />
                <ReviewLine label="Location" value={String(d.location || "None")} />
                <ReviewLine label="Attendees" value={arrayText(d.attendees) || "Just you"} />
                <ReviewLine label="Notes" value={String(d.description || "None")} />
              </>
            )}
            <ReviewLine label="Calendar" value={String(d.calendarId || "primary")} />
            <Text style={s.small}>
              {action.kind === "calendar.delete"
                ? "This removes the event and may notify its attendees."
                : "Attendees may receive an invitation or update from your connected calendar."}
            </Text>
          </>
        )}
      </Card>
      <ErrorNotice error={error || action.error} />
      {!!action.result && (
        <Card style={{ marginTop: 16, backgroundColor: colors.green, padding: 18 }}>
          <Text selectable style={s.text}>
            {resultSummary(action.result)}
          </Text>
        </Card>
      )}
      {pending ? (
        <>
          <Text style={[s.small, { marginVertical: 17 }]}>
            Review expires{" "}
            {new Date(action.expiresAt).toLocaleString(undefined, {
              year: "numeric",
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
              timeZoneName: "short",
            })}
            . Your approval applies only to the details shown above.
          </Text>
          <View style={[s.row, { gap: 10, flexWrap: "wrap" }]}>
            <Button primary icon={Check} busy={busy} onPress={() => void decide("approve")}>
              {w.mode === "sample"
                ? "Approve locally"
                : email
                  ? "Approve & send"
                  : "Approve change"}
            </Button>
            {action.kind !== "calendar.delete" && (
              <Button icon={Edit3} disabled={busy} onPress={() => void edit()}>
                Edit details
              </Button>
            )}
            <Button icon={X} disabled={busy} onPress={() => void decide("deny")}>
              Don’t proceed
            </Button>
          </View>
        </>
      ) : (
        <Button style={{ alignSelf: "flex-start", marginTop: 19 }} onPress={close}>
          Done
        </Button>
      )}
    </Sheet>
  );
}
function arrayText(value: unknown) {
  return Array.isArray(value) ? value.map(String).join(", ") : "";
}
function ReviewLine({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ gap: 4 }}>
      <Text style={s.label}>{label}</Text>
      <Text selectable style={s.text}>
        {value}
      </Text>
    </View>
  );
}
function versionChangeLabel(changes: NonNullable<Site["versions"][number]["changes"]>) {
  const parts = [
    `${changes.filesChanged} file${changes.filesChanged === 1 ? "" : "s"} changed`,
    ...(changes.additions ? [`+${changes.additions}`] : []),
    ...(changes.deletions ? [`−${changes.deletions}`] : []),
  ];
  return parts.join(" · ");
}

interface DomainInstructions {
  txt: { name: string; value: string };
  cname: { host: string; target: string };
}
interface DomainResult {
  site: Site;
  instructions?: DomainInstructions;
  verification?: {
    verified: boolean;
    txtMatched: boolean;
    cnameMatched: boolean;
    expectedTxt: string;
    target: string;
  };
}

function SiteDetail({ siteId }: { siteId: string }) {
  const { api, refresh, close, notify } = useWorkspace();
  const [site, setSite] = useState<Site>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [diff, setDiff] = useState<SiteDiff>();
  const [diffVersionId, setDiffVersionId] = useState<string>();
  const [domainInput, setDomainInput] = useState("");
  const [domainBusy, setDomainBusy] = useState("");
  const [domainNote, setDomainNote] = useState("");
  const [instructions, setInstructions] = useState<DomainInstructions>();
  useEffect(() => {
    let active = true;
    setError("");
    void api
      .request<Site>(`/api/sites/${siteId}`)
      .then((value) => {
        if (active) setSite(value);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [api, siteId]);
  async function compare(versionId: string) {
    setBusy(`diff:${versionId}`);
    setError("");
    try {
      const value = await api.request<SiteDiff>(
        `/api/sites/${siteId}/diff?to=${encodeURIComponent(versionId)}`,
      );
      setDiff(value);
      setDiffVersionId(versionId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }
  async function restore(versionId: string) {
    setBusy(`restore:${versionId}`);
    setError("");
    try {
      const value = await api.request<Site>(`/api/sites/${siteId}/rollback`, { versionId });
      setSite(value);
      setDiff(undefined);
      setDiffVersionId(undefined);
      await refresh();
      notify(`Restored ${value.name}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }
  async function addDomain() {
    if (!site || !domainInput.trim()) return;
    setDomainBusy("add");
    setDomainNote("");
    setError("");
    try {
      const result = await api.request<DomainResult>(`/api/sites/${site.id}/domains`, {
        domain: domainInput.trim(),
      });
      setSite(result.site);
      setDomainInput("");
      if (result.instructions) setInstructions(result.instructions);
      setDomainNote("Domain added. Add the DNS records, then verify.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDomainBusy("");
    }
  }
  async function verifyDomain(host: string) {
    if (!site) return;
    setDomainBusy(`verify:${host}`);
    setDomainNote("");
    setError("");
    try {
      const result = await api.request<DomainResult>(
        `/api/sites/${site.id}/domains/${encodeURIComponent(host)}/verify`,
        {},
      );
      setSite(result.site);
      if (result.verification?.verified) {
        setDomainNote(`${host} is verified.`);
        setInstructions(undefined);
      } else if (result.verification) {
        setDomainNote(
          `Not verified yet — TXT ${result.verification.txtMatched ? "found" : "missing"}, CNAME ${
            result.verification.cnameMatched ? "found" : "missing"
          }.`,
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDomainBusy("");
    }
  }
  async function removeDomain(host: string) {
    if (!site) return;
    setDomainBusy(`remove:${host}`);
    setError("");
    try {
      const result = await api.request<DomainResult>(
        `/api/sites/${site.id}/domains/${encodeURIComponent(host)}`,
        undefined,
        "DELETE",
      );
      setSite(result.site);
      setDomainNote(`Removed ${host}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDomainBusy("");
    }
  }
  const active = site?.versions.find((version) => version.id === site.activeVersionId);
  return (
    <Sheet
      title={site?.name || "Published site"}
      subtitle={
        site
          ? `${site.versions.length} version${site.versions.length === 1 ? "" : "s"} · ${active?.entry ?? site.entry ?? ""}`
          : "Loading site"
      }
      onClose={close}
      wide
    >
      <ErrorNotice error={error} />
      {!site ? (
        <ActivityIndicator />
      ) : (
        <>
          <Card style={{ gap: 10 }}>
            <View style={[s.between, { gap: 10, flexWrap: "wrap" }]}>
              <View style={{ flex: 1, gap: 4, minWidth: 180 }}>
                <Text style={s.heading}>{site.name}</Text>
                <Text style={s.small}>{active?.entry ?? site.entry}</Text>
                {active?.changes && (
                  <Text style={s.small}>{versionChangeLabel(active.changes)}</Text>
                )}
              </View>
              <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
                {site.previewUrl && (
                  <Button
                    small
                    primary
                    icon={Globe2}
                    onPress={() => void Linking.openURL(site.previewUrl as string)}
                  >
                    Open preview
                  </Button>
                )}
                {(active?.downloadUrl || site.downloadUrl) && (
                  <Button
                    small
                    icon={Download}
                    onPress={() =>
                      void Linking.openURL((active?.downloadUrl ?? site.downloadUrl) as string)
                    }
                  >
                    Download ZIP
                  </Button>
                )}
                {active?.github?.url && (
                  <Button small onPress={() => void Linking.openURL(active.github!.url)}>
                    GitHub repo
                  </Button>
                )}
              </View>
            </View>
            {!!active?.note && <Text style={s.muted}>{active.note}</Text>}
          </Card>
          <Card style={{ gap: 10 }}>
            <SectionHeading title="Custom domains" />
            <Text style={s.small}>
              Connect a domain you own. Add the TXT and CNAME records shown below, then verify.
              Traffic is served by HyperCode after the domain is verified and the edge certificate
              is enabled for the host.
            </Text>
            {(site.domains ?? []).map((domain) => (
              <View
                key={domain.host}
                style={[
                  s.between,
                  { gap: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.line },
                ]}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text selectable style={s.text}>
                    {domain.host}
                  </Text>
                  <Text style={s.small}>
                    {domain.status === "verified" ? "Verified" : "Pending DNS verification"}
                    {domain.verifiedAt ? ` · ${dateLabel(domain.verifiedAt)}` : ""}
                  </Text>
                </View>
                <View style={[s.row, { gap: 6, flexWrap: "wrap" }]}>
                  <Chip>{domain.status}</Chip>
                  {domain.status !== "verified" && (
                    <Button
                      small
                      busy={domainBusy === `verify:${domain.host}`}
                      onPress={() => void verifyDomain(domain.host)}
                    >
                      Verify
                    </Button>
                  )}
                  <Button
                    small
                    danger
                    busy={domainBusy === `remove:${domain.host}`}
                    onPress={() => void removeDomain(domain.host)}
                  >
                    Remove
                  </Button>
                </View>
              </View>
            ))}
            {instructions && (
              <View style={{ gap: 4 }}>
                <Text selectable style={s.small}>
                  TXT {instructions.txt.name} = {instructions.txt.value}
                </Text>
                <Text selectable style={s.small}>
                  CNAME {instructions.cname.host} → {instructions.cname.target}
                </Text>
              </View>
            )}
            {!!domainNote && <Text style={s.small}>{domainNote}</Text>}
            <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
              <View style={{ flex: 1, minWidth: 180 }}>
                <Field
                  label="Custom domain"
                  value={domainInput}
                  onChangeText={setDomainInput}
                  placeholder="www.example.com"
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>
              <Button
                small
                primary
                busy={domainBusy === "add"}
                disabled={!domainInput.trim()}
                onPress={() => void addDomain()}
              >
                Add domain
              </Button>
            </View>
          </Card>
          <View style={{ gap: 10 }}>
            <SectionHeading title="Versions" />
            {site.versions.map((version) => (
              <Card key={version.id} style={{ gap: 8 }}>
                <View style={[s.between, { gap: 10 }]}>
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={s.text}>
                      {version.id === site.activeVersionId ? "Active · " : ""}
                      {version.note || dateLabel(version.createdAt)}
                    </Text>
                    <Text style={s.small}>
                      {dateLabel(version.createdAt)} · {version.files.length} file
                      {version.files.length === 1 ? "" : "s"}
                      {version.changes ? ` · ${versionChangeLabel(version.changes)}` : ""}
                    </Text>
                    {version.github?.url && (
                      <Text style={s.small}>GitHub: {version.github.repo}</Text>
                    )}
                  </View>
                  <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
                    <Button
                      small
                      busy={busy === `diff:${version.id}`}
                      onPress={() => void compare(version.id)}
                    >
                      Changes
                    </Button>
                    {version.downloadUrl && (
                      <Button
                        small
                        onPress={() => void Linking.openURL(version.downloadUrl as string)}
                      >
                        ZIP
                      </Button>
                    )}
                    {version.id !== site.activeVersionId && (
                      <Button
                        small
                        busy={busy === `restore:${version.id}`}
                        onPress={() => void restore(version.id)}
                      >
                        Restore
                      </Button>
                    )}
                  </View>
                </View>
                {diff && diffVersionId === version.id && (
                  <View style={{ gap: 10, marginTop: 4 }}>
                    <Text style={s.small}>
                      Changes vs {diff.fromVersionId ? "previous version" : "an empty site"} ·{" "}
                      {versionChangeLabel(diff.changes)}
                    </Text>
                    {!diff.files.length && <Text style={s.muted}>No content changes.</Text>}
                    {diff.files.map((file) => (
                      <View
                        key={file.path}
                        style={{
                          gap: 4,
                          paddingTop: 8,
                          borderTopWidth: 1,
                          borderTopColor: colors.line,
                        }}
                      >
                        <Text selectable style={[s.text, { fontWeight: "600" }]}>
                          {file.path} · {file.status} · +{file.additions} −{file.deletions}
                          {file.binary ? " · binary" : ""}
                          {file.truncated ? " · truncated" : ""}
                        </Text>
                        {file.hunks.map((hunk, hunkIndex) => (
                          <View key={`${file.path}-${hunkIndex}`} style={{ gap: 1 }}>
                            {hunk.lines.slice(0, 160).map((line, lineIndex) => (
                              <Text
                                key={lineIndex}
                                selectable
                                style={{
                                  fontFamily: Platform.OS === "web" ? "monospace" : "Courier",
                                  fontSize: 12,
                                  color:
                                    line.type === "added"
                                      ? colors.success
                                      : line.type === "removed"
                                        ? colors.danger
                                        : colors.muted,
                                }}
                              >
                                {line.type === "added" ? "+" : line.type === "removed" ? "-" : " "}
                                {line.text}
                              </Text>
                            ))}
                            {hunk.lines.length > 160 && (
                              <Text style={s.small}>
                                … {hunk.lines.length - 160} more lines
                              </Text>
                            )}
                          </View>
                        ))}
                      </View>
                    ))}
                  </View>
                )}
              </Card>
            ))}
          </View>
        </>
      )}
    </Sheet>
  );
}

interface FileShareView {
  id: string;
  fileId: string;
  fileName: string;
  createdAt: string;
  expiresAt: string;
  downloads: number;
  expired: boolean;
  url: string;
}

function withDownloadParam(value: string) {
  return `${value}${value.includes("?") ? "&" : "?"}download=1`;
}

function triggerWebDownload(value: string) {
  if (typeof document === "undefined") {
    void Linking.openURL(value);
    return;
  }
  const link = document.createElement("a");
  link.href = value;
  link.target = "_blank";
  link.rel = "noopener";
  link.download = "";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function FileDetail({ file: f }: { file: Artifact }) {
  const { api, refresh, open, close } = useWorkspace();
  const [shares, setShares] = useState<FileShareView[]>([]);
  const [shareBusy, setShareBusy] = useState("");
  useEffect(() => {
    let active = true;
    void api
      .request<FileShareView[]>(`/api/files/${f.id}/shares`)
      .then((value) => {
        if (active) setShares(value);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api, f.id]);
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    Object.fromEntries(
      (f.fields || [])
        .filter((field) => field.type !== "unsupported")
        .map((field) => [
          field.name,
          field.type === "checkbox" ? field.value === "true" || field.value === "Yes" : field.value,
        ]),
    ),
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const url = api.url(f.url || `/api/files/${f.id}/content`);
  const previewUrl = f.previewUrl;
  const isPdf = f.mimeType === "application/pdf";
  const isImage = f.mimeType.startsWith("image/");
  const isHtml = Boolean(previewUrl);
  const isAudio = f.mimeType.startsWith("audio/");
  const isVideo = f.mimeType.startsWith("video/");
  const isOffice =
    /\.(?:docx|pptx|xlsx)$/i.test(f.name) ||
    f.mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    f.mimeType === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    f.mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const isLegacyOffice =
    /\.(?:doc|ppt|xls)$/i.test(f.name) ||
    ["application/msword", "application/vnd.ms-powerpoint", "application/vnd.ms-excel"].includes(
      f.mimeType,
    );
  const isText =
    !isPdf &&
    !isImage &&
    !isHtml &&
    !isAudio &&
    !isVideo &&
    !isOffice &&
    !isLegacyOffice &&
    (f.mimeType.startsWith("text/") ||
      f.mimeType === "application/json" ||
      f.mimeType === "application/xml" ||
      /\.(?:md|mdx|txt|csv|json|log|ya?ml|xml)$/i.test(f.name));
  const hasTextPreview = isText || isOffice;
  const [textKind, setTextKind] = useState("text");
  const [textPreview, setTextPreview] = useState<string>();
  const [textError, setTextError] = useState("");
  const [textLoading, setTextLoading] = useState(false);
  useEffect(() => {
    if (!hasTextPreview) return;
    let active = true;
    setTextLoading(true);
    setTextError("");
    void api
      .request<{ kind: string; text: string }>(`/api/files/${f.id}/text`)
      .then((result) => {
        if (!active) return;
        setTextKind(result.kind);
        setTextPreview(result.text.slice(0, 200_000));
      })
      .catch((e) => {
        if (active) setTextError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (active) setTextLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, f.id, hasTextPreview]);
  async function fill() {
    setBusy(true);
    setError("");
    try {
      const file = await api.request<Artifact>(`/api/files/${f.id}/fill`, { fields: values });
      await refresh();
      open({ type: "file", file });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function share() {
    setError("");
    try {
      const downloadUrl = withDownloadParam(url);
      if (Platform.OS === "web") {
        triggerWebDownload(downloadUrl);
        return;
      }
      const extension = f.name.includes(".") ? f.name.split(".").pop() : "bin";
      const target = `${FileSystem.cacheDirectory}${f.id}.${extension}`;
      await FileSystem.downloadAsync(downloadUrl, target, {
        headers: { Authorization: `Bearer ${api.token}` },
      });
      if (await Sharing.isAvailableAsync())
        await Sharing.shareAsync(target, { mimeType: f.mimeType || "application/octet-stream" });
      else throw new Error("Sharing is not available on this device.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  async function createShareLink() {
    setShareBusy("create");
    setError("");
    try {
      const share = await api.request<FileShareView>(`/api/files/${f.id}/shares`, {
        expiresInDays: 7,
      });
      setShares((current) => [share, ...current.filter((item) => item.id !== share.id)]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setShareBusy("");
    }
  }
  async function revokeShareLink(id: string) {
    setShareBusy(`revoke:${id}`);
    setError("");
    try {
      await api.request(`/api/shares/${id}`, undefined, "DELETE");
      setShares((current) => current.filter((item) => item.id !== id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setShareBusy("");
    }
  }
  return (
    <Sheet
      title={f.name}
      subtitle={
        isPdf
          ? `${f.pageCount} pages · ${Math.max(1, Math.round(f.size / 1024))} KB · ${f.source}`
          : isHtml
            ? `Web page · ${Math.max(1, Math.round(f.size / 1024))} KB · ${f.source}`
            : `${f.mimeType} · ${Math.max(1, Math.round(f.size / 1024))} KB · ${f.source}`
      }
      onClose={close}
      wide
    >
      {isPdf ? (
        <PdfReader url={url} token={api.token} pageCount={f.pageCount} />
      ) : isImage ? (
        <Image
          source={{ uri: url }}
          style={{ width: "100%", height: 430, borderRadius: 14, backgroundColor: colors.canvas }}
          resizeMode="contain"
        />
      ) : isHtml ? (
        Platform.OS === "web" && previewUrl ? (
          <iframe
            title="Web preview"
            src={previewUrl}
            sandbox="allow-scripts allow-forms allow-popups allow-modals"
            style={{ height: 560, width: "100%", border: 0, borderRadius: 14, background: "#fff" }}
          />
        ) : (
          <Card>
            <Empty
              icon={Globe2}
              title="Web page ready"
              detail="Open the sandboxed preview in your browser."
            />
          </Card>
        )
      ) : hasTextPreview ? (
        <Card style={{ gap: 8 }}>
          <Text style={s.small}>
            {isOffice
              ? `${textKind === "text" ? "Office" : textKind.toUpperCase()} text preview · layout may differ from the original`
              : "Text preview"}
          </Text>
          {textLoading ? (
            <ActivityIndicator />
          ) : textError ? (
            <ErrorNotice error={textError} />
          ) : textPreview?.trim() ? (
            <ScrollView style={{ maxHeight: 360 }} nestedScrollEnabled>
              <Text
                selectable
                style={{
                  fontFamily: Platform.OS === "web" ? "monospace" : "Courier",
                  fontSize: 12,
                  lineHeight: 18,
                  color: colors.text,
                }}
              >
                {textPreview}
              </Text>
            </ScrollView>
          ) : (
            <Text style={s.muted}>
              No extractable text was found in this document. Download it to open the original.
            </Text>
          )}
          {(textPreview?.length ?? 0) >= 200_000 && (
            <Text style={s.small}>Preview truncated at 200,000 characters.</Text>
          )}
        </Card>
      ) : isLegacyOffice ? (
        <Card>
          <Empty
            icon={FileText}
            title="Legacy Office document"
            detail="Upload and download are supported. Download to open .doc, .ppt or .xls in Office; save as .docx, .pptx or .xlsx to get an inline text preview."
          />
        </Card>
      ) : isAudio || isVideo ? (
        Platform.OS === "web" ? (
          <Card>
            {isAudio ? (
              <audio controls src={url} style={{ width: "100%" }} />
            ) : (
              <video
                controls
                src={url}
                style={{ width: "100%", maxHeight: 430, borderRadius: 14, background: "#000" }}
              />
            )}
          </Card>
        ) : (
          <Card>
            <Empty
              icon={FileText}
              title={isAudio ? "Audio file" : "Video file"}
              detail="Download or share to play on this device."
            />
          </Card>
        )
      ) : (
        <Card>
          <Empty
            icon={FileText}
            title="File ready to share"
            detail="No inline preview for this file type. Download or share it to open in another app."
          />
        </Card>
      )}
      <View style={[s.row, { gap: 10, marginVertical: 18, flexWrap: "wrap" }]}>
        {previewUrl && (
          <Button icon={Globe2} onPress={() => void Linking.openURL(previewUrl)}>
            {Platform.OS === "web" ? "Open preview in new tab" : "Open preview"}
          </Button>
        )}
        {Platform.OS === "web" && !previewUrl && (
          <Button icon={Globe2} onPress={() => void Linking.openURL(url)}>
            Open in new tab
          </Button>
        )}
        <Button icon={Download} onPress={() => void share()}>
          {Platform.OS === "web" ? "Download" : "Save or share"}
        </Button>
        <Button
          icon={Send}
          onPress={() => open({ type: "email", draft: { attachmentIds: [f.id] } })}
        >
          Attach to email
        </Button>
        <Button
          icon={Link2}
          busy={shareBusy === "create"}
          onPress={() => void createShareLink()}
        >
          Create share link
        </Button>
      </View>
      {shares.length > 0 && (
        <Card style={{ gap: 8, marginBottom: 18 }}>
          <SectionHeading title="Share links" />
          <Text style={s.small}>
            Public links expire after 7 days and can be revoked at any time. Anyone with the link
            can view or download this file.
          </Text>
          {shares.map((item) => (
            <View
              key={item.id}
              style={[
                s.between,
                { gap: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.line },
              ]}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text selectable numberOfLines={2} style={s.small}>
                  {item.url}
                </Text>
                <Text style={s.small}>
                  {item.expired ? "Expired" : `Expires ${dateLabel(item.expiresAt)}`} ·{" "}
                  {item.downloads} download{item.downloads === 1 ? "" : "s"}
                </Text>
              </View>
              <View style={[s.row, { gap: 6 }]}>
                {!item.expired && (
                  <Button small onPress={() => void Linking.openURL(item.url)}>
                    Open
                  </Button>
                )}
                <Button
                  small
                  danger
                  busy={shareBusy === `revoke:${item.id}`}
                  onPress={() => void revokeShareLink(item.id)}
                >
                  Revoke
                </Button>
              </View>
            </View>
          ))}
        </Card>
      )}
      {isPdf && f.fields && f.fields.length > 0 && (
        <Card>
          <SectionHeading title="Fill this form" />
          <Text style={[s.muted, { marginBottom: 18 }]}>
            Add your details below. Saving creates a new copy and keeps the original intact.
          </Text>
          {f.fields.map((field) =>
            field.type === "unsupported" ? (
              <Text key={field.name} style={s.muted}>
                {field.name} · this field type is not supported
              </Text>
            ) : field.type === "checkbox" ? (
              <CheckRow
                key={field.name}
                checked={!!values[field.name]}
                label={field.name.replace(/_/g, " ").replace(/^./, (s) => s.toUpperCase())}
                onPress={() => setValues({ ...values, [field.name]: !values[field.name] })}
              />
            ) : (
              <Field
                key={field.name}
                label={field.name.replace(/_/g, " ").replace(/^./, (s) => s.toUpperCase())}
                value={String(values[field.name] || "")}
                onChangeText={(value) => setValues({ ...values, [field.name]: value })}
              />
            ),
          )}
          <Button primary icon={Save} busy={busy} onPress={() => void fill()}>
            Save filled copy
          </Button>
        </Card>
      )}
      <ErrorNotice error={error} />
      <Text style={[s.small, { marginTop: 15 }]}>
        Added {dateLabel(f.createdAt)}
        {f.parentId ? " · filled copy" : ""}
      </Text>
    </Sheet>
  );
}
function BrowserDetail({ initial }: { initial: BrowserSession }) {
  const { workspace: w, api, refresh, close, notify } = useWorkspace();
  const [local, setLocal] = useState(initial);
  const [url, setUrl] = useState(initial.url);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const latest = w.browsers.find((b) => b.id === initial.id);
  const browser = {
    ...(latest && latest.updatedAt > local.updatedAt ? latest : local),
    consoleUrl: local.consoleUrl,
    previewUrl: local.previewUrl,
  };
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void api
      .request<BrowserSession>(`/api/browsers/${initial.id}`)
      .then((session) => {
        if (active) {
          setLocal(session);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [api, initial.id, retry]);
  async function importDownloads() {
    setBusy(true);
    setError("");
    try {
      const result = await api.request<{
        files: Artifact[];
        failures: { name: string; message: string }[];
      }>(`/api/browsers/${browser.id}/import-downloads`, {});
      await refresh();
      if (result.failures.length)
        setError(
          result.failures.map((failure) => `${failure.name}: ${failure.message}`).join("\n"),
        );
      const files = result.files;
      notify(
        files.length
          ? `${files.length} PDF download${files.length === 1 ? "" : "s"} added to Files.`
          : "No new PDF downloads in this session.",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function mutate(end = false) {
    if (busy || loading) return;
    setBusy(true);
    setError("");
    try {
      const result = await api.request<BrowserSession>(
        `/api/browsers/${browser.id}/${end ? "close" : browser.status === "closed" ? "reopen" : "navigate"}`,
        end ? {} : { url: browserAddress(url) },
      );
      setLocal(result);
      setUrl(result.url);
      await refresh();
      if (end) close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Sheet
      title={browserSite(browser.url)}
      subtitle={`${browser.status} · updated ${timeLabel(browser.updatedAt)}`}
      onClose={close}
      wide
    >
      <View style={[s.row, { gap: 10, marginBottom: 16 }]}>
        <View style={{ flex: 1 }}>
          <Field
            label="Website address"
            value={url}
            onChangeText={setUrl}
            autoCapitalize="none"
            keyboardType="url"
            onSubmitEditing={() => void mutate()}
          />
        </View>
        <Button primary busy={busy} disabled={loading || !url.trim()} onPress={() => void mutate()}>
          {browser.status === "closed" ? "Reopen" : browser.status === "error" ? "Reconnect" : "Go"}
        </Button>
      </View>
      <ErrorNotice error={error} />
      {loading ? (
        <View style={[s.row, { gap: 10, paddingVertical: 24 }]}>
          {error ? (
            <Button onPress={() => setRetry(retry + 1)}>Retry connection</Button>
          ) : (
            <>
              <ActivityIndicator color={colors.blueDark} />
              <Text style={s.muted}>Connecting to your browser…</Text>
            </>
          )}
        </View>
      ) : browser.status === "active" ? (
        <BrowserConsole browser={browser} onSession={setLocal} />
      ) : (
        <Empty
          icon={Globe2}
          title={
            browser.status === "closed" ? "This session is closed" : "Preview is not available"
          }
          detail={
            browser.status === "closed"
              ? "Your profile and downloads are saved. Reopen to continue where you left off."
              : "Reconnect to continue with your saved browser profile."
          }
        />
      )}
      <View style={[s.row, { gap: 10, marginTop: 18, flexWrap: "wrap" }]}>
        {!loading && browser.status === "active" && browser.consoleUrl && (
          <Button
            icon={ExternalLink}
            onPress={() => void Linking.openURL(api.url(browser.consoleUrl || ""))}
          >
            Open browser in a window
          </Button>
        )}
        {!loading && (
          <Button icon={RotateCw} disabled={busy} onPress={() => setRetry(retry + 1)}>
            Refresh connection
          </Button>
        )}
        {!loading && browser.status !== "closed" && (
          <Button icon={Download} busy={busy} onPress={() => void importDownloads()}>
            Import PDF downloads
          </Button>
        )}
        {!loading && browser.status !== "closed" && (
          <Button icon={X} danger busy={busy} onPress={() => void mutate(true)}>
            Close session
          </Button>
        )}
        <Button primary onPress={close}>
          Done
        </Button>
      </View>
    </Sheet>
  );
}
