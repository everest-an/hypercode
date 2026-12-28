import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import * as ImagePicker from "expo-image-picker";
import * as Sharing from "expo-sharing";
import ArrowDownToLine from "lucide-react-native/dist/esm/icons/arrow-down-to-line.js";
import ArrowUpRight from "lucide-react-native/dist/esm/icons/arrow-up-right.js";
import CalendarDays from "lucide-react-native/dist/esm/icons/calendar-days.js";
import Check from "lucide-react-native/dist/esm/icons/check.js";
import CheckCheck from "lucide-react-native/dist/esm/icons/check-check.js";
import ChevronLeft from "lucide-react-native/dist/esm/icons/chevron-left.js";
import ChevronRight from "lucide-react-native/dist/esm/icons/chevron-right.js";
import Clock3 from "lucide-react-native/dist/esm/icons/clock-3.js";
import Database from "lucide-react-native/dist/esm/icons/database.js";
import FileText from "lucide-react-native/dist/esm/icons/file-text.js";
import GitBranch from "lucide-react-native/dist/esm/icons/git-branch.js";
import Globe2 from "lucide-react-native/dist/esm/icons/earth.js";
import ImageIcon from "lucide-react-native/dist/esm/icons/image.js";
import Inbox from "lucide-react-native/dist/esm/icons/inbox.js";
import Link2 from "lucide-react-native/dist/esm/icons/link-2.js";
import Mail from "lucide-react-native/dist/esm/icons/mail.js";
import Plus from "lucide-react-native/dist/esm/icons/plus.js";
import Search from "lucide-react-native/dist/esm/icons/search.js";
import ShieldCheck from "lucide-react-native/dist/esm/icons/shield-check.js";
import Sparkles from "lucide-react-native/dist/esm/icons/sparkles.js";
import Upload from "lucide-react-native/dist/esm/icons/upload.js";
import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Image,
  Linking,
  Platform,
  Pressable,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import type {
  Artifact,
  BrowserSession,
  CalendarEvent,
  EmailDraft,
} from "../../../packages/domain/src";
import { AwarenessSheet } from "./awareness-sheet";
import { localDateTime, zonedInstant } from "./date-time";
import { waitForGoogleHandback } from "./google-return";
import { buyPro, finishPurchase, loadProProduct, restorePro, syncPurchase } from "./iap";
import { GithubSheet } from "./github-sheet";
import { MailboxSheet } from "./mailbox-sheet";
import { MdhubSheet } from "./mdhub-sheet";
import {
  Button,
  Card,
  Chip,
  colors,
  dateLabel,
  Empty,
  ErrorNotice,
  Field,
  IconButton,
  LinkRow,
  Mascot,
  relativeDate,
  resultSummary,
  SectionHeading,
  Sheet,
  s,
  timeLabel,
} from "./ui";
import { useWorkspace } from "./workspace";

function todayDate() {
  return localDateTime(new Date().toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone)
    .date;
}
function eventDate(event: CalendarEvent) {
  return event.allDay ? event.start : localDateTime(event.start, event.timeZone).date;
}
export function TodayScreen() {
  const { workspace: w, navigate, open, ask } = useWorkspace();
  const wide = useWindowDimensions().width > 1180;
  const pending = w.actions.filter((a) => a.status === "awaiting_review");
  const unread = w.mail.filter((m) => m.unread);
  const today = todayDate();
  const events = w.events
    .filter((e) => eventDate(e) === today)
    .sort((a, b) => a.start.localeCompare(b.start));
  return (
    <View style={{ gap: 25 }}>
      <View
        style={[
          {
            backgroundColor: "#E8F2F8",
            borderRadius: 24,
            padding: 32,
            minHeight: 228,
            overflow: "hidden",
          },
          s.row,
        ]}
      >
        <View style={{ flex: 1, gap: 15, zIndex: 1 }}>
          <View style={[s.row, { gap: 7 }]}>
            <Sparkles size={13} color={colors.blueDark} />
            <Text style={[s.label, { color: colors.blueDark }]}>A little clarity, every day</Text>
          </View>
          <Text
            style={{
              fontSize: wide ? 39 : 29,
              lineHeight: wide ? 45 : 36,
              letterSpacing: -1.7,
              fontWeight: "500",
              color: colors.text,
            }}
          >
            Your day, with a little{"\n"}more room to breathe.
          </Text>
          <Text style={[s.muted, { maxWidth: 420, color: "#617680" }]}>
            {events.length ? `${events.length} things on your calendar` : "Your calendar has room"}
            {unread.length ? `, ${unread.length} unread emails` : ""}.{"\n"}Let’s make space for
            what matters.
          </Text>
          <Button
            onPress={() => ask("Help me plan my day")}
            icon={Sparkles}
            primary
            style={{ alignSelf: "flex-start", marginTop: 5 }}
          >
            Plan my day
          </Button>
        </View>
        {wide && (
          <View style={{ width: 220, height: 210, alignItems: "center", justifyContent: "center" }}>
            <View
              style={{
                position: "absolute",
                width: 190,
                height: 190,
                borderRadius: 100,
                backgroundColor: "#DAEAF2",
              }}
            />
            <View
              style={{
                position: "absolute",
                width: 145,
                height: 145,
                borderRadius: 80,
                borderWidth: 1,
                borderColor: "#C8DBE6",
              }}
            />
            <Mascot size={94} />
            <View
              style={[
                s.row,
                {
                  position: "absolute",
                  top: 17,
                  left: -19,
                  padding: 11,
                  gap: 7,
                  backgroundColor: "#0E0F11",
                  borderRadius: 13,
                  transform: [{ rotate: "-7deg" }],
                },
              ]}
            >
              <Check size={14} color="#739174" />
              <Text style={s.small}>A lighter day</Text>
            </View>
            <View
              style={[
                s.row,
                {
                  position: "absolute",
                  bottom: 18,
                  right: -8,
                  padding: 12,
                  gap: 8,
                  backgroundColor: "#0E0F11",
                  borderRadius: 13,
                  transform: [{ rotate: "5deg" }],
                },
              ]}
            >
              <CalendarDays size={17} color={colors.blueDark} />
              <Text style={s.small}>Everything, together</Text>
            </View>
          </View>
        )}
      </View>
      <View style={{ flexDirection: "row", gap: 13, flexWrap: "wrap" }}>
        {[
          {
            label: "UNREAD EMAILS",
            value: unread.length,
            note: "A fresh look at your inbox",
            icon: Mail,
            section: "mail" as const,
            tint: colors.sky,
          },
          {
            label: "ON THE CALENDAR",
            value: events.length,
            note: "Make room for your priorities",
            icon: CalendarDays,
            section: "calendar" as const,
            tint: colors.green,
          },
          {
            label: "WAITING FOR YOU",
            value: pending.length,
            note: "Your review keeps things moving",
            icon: ShieldCheck,
            section: "activity" as const,
            tint: colors.lavender,
          },
        ].map((item) => (
          <Pressable
            key={item.label}
            accessibilityRole="button"
            onPress={() => navigate(item.section)}
            style={{ flex: 1, minWidth: 180 }}
          >
            <Card style={{ padding: 21, height: 126 }}>
              <View style={s.between}>
                <Text style={[s.label, { fontSize: 9, letterSpacing: 1 }]}>{item.label}</Text>
                <View
                  style={[
                    s.iconBox,
                    { width: 31, height: 31, borderRadius: 10, backgroundColor: item.tint },
                  ]}
                >
                  <item.icon size={15} color={colors.text} />
                </View>
              </View>
              <Text style={{ fontSize: 29, color: colors.text, letterSpacing: -1, marginTop: -2 }}>
                {String(item.value).padStart(2, "0")}
              </Text>
              <Text style={[s.small, { fontSize: 10, marginTop: 3 }]}>{item.note}</Text>
            </Card>
          </Pressable>
        ))}
      </View>
      <View style={{ flexDirection: wide ? "row" : "column", gap: 22 }}>
        <Card style={{ flex: 1 }}>
          <SectionHeading
            title="On your calendar"
            action="Full calendar"
            onPress={() => navigate("calendar")}
          />
          {events.length ? (
            events.slice(0, 3).map((e, i) => <AgendaRow key={e.id} event={e} index={i} />)
          ) : (
            <Empty
              icon={CalendarDays}
              title="Some breathing room"
              detail="No events scheduled today."
            />
          )}
          <Pressable
            onPress={() => open({ type: "event" })}
            style={[
              s.row,
              {
                gap: 8,
                paddingTop: 15,
                marginTop: 9,
                borderTopWidth: 1,
                borderTopColor: colors.line,
              },
            ]}
          >
            <Plus size={15} color={colors.muted} />
            <Text style={s.small}>Make time for something</Text>
          </Pressable>
        </Card>
        <Card style={{ flex: 1 }}>
          <SectionHeading
            title="From your inbox"
            action="Open mail"
            onPress={() => navigate("mail")}
          />
          {w.mail.length ? (
            w.mail.slice(0, 3).map((m, i) => (
              <Pressable
                key={m.id}
                onPress={() => open({ type: "mail", mail: m })}
                style={[
                  s.row,
                  {
                    gap: 12,
                    paddingVertical: 13,
                    borderTopWidth: i ? 1 : 0,
                    borderTopColor: colors.line,
                  },
                ]}
              >
                <Avatar name={m.sender} index={i} />
                <View style={{ flex: 1, gap: 3 }}>
                  <View style={s.between}>
                    <Text style={[s.text, { fontSize: 12, fontWeight: "600" }]}>{m.sender}</Text>
                    <Text style={[s.small, { fontSize: 10 }]}>{timeLabel(m.date)}</Text>
                  </View>
                  <Text numberOfLines={1} style={[s.text, { fontSize: 12, lineHeight: 18 }]}>
                    {m.subject}
                  </Text>
                  <Text numberOfLines={1} style={[s.small, { fontSize: 11 }]}>
                    {m.body.replace(/\n/g, " ")}
                  </Text>
                </View>
                {m.unread && (
                  <View
                    style={{ width: 5, height: 5, borderRadius: 4, backgroundColor: "#78ABD0" }}
                  />
                )}
              </Pressable>
            ))
          ) : (
            <Empty
              icon={Inbox}
              title="Inbox is quiet"
              detail="Connect Google to bring your messages here."
            />
          )}
        </Card>
      </View>
      <View style={{ flexDirection: wide ? "row" : "column", gap: 22 }}>
        <Card style={{ flex: 1, backgroundColor: "#16181C" }}>
          <SectionHeading title="A hand with the little things" />
          <Text style={[s.muted, { marginBottom: 15 }]}>
            Start with a thought. We’ll take it from there.
          </Text>
          {[
            "What needs my attention today?",
            "Help me catch up on my inbox",
            "Show my recent documents",
          ].map((prompt) => (
            <Pressable
              key={prompt}
              onPress={() => ask(prompt)}
              style={[
                s.between,
                { borderTopWidth: 1, borderTopColor: "#E1E2D9", paddingVertical: 13 },
              ]}
            >
              <Text style={[s.text, { fontSize: 12 }]}>{prompt}</Text>
              <ArrowUpRight size={15} color={colors.muted} />
            </Pressable>
          ))}
        </Card>
        <Card style={{ flex: 1 }}>
          <SectionHeading
            title={pending.length ? "Ready for your review" : "Recent activity"}
            action="View all"
            onPress={() => navigate("activity")}
          />
          {pending.length
            ? pending
                .slice(0, 3)
                .map((a) => (
                  <LinkRow
                    key={a.id}
                    title={a.title}
                    detail="Prepared · waiting for your approval"
                    onPress={() => open({ type: "review", action: a })}
                    icon={ShieldCheck}
                    tint={colors.lavender}
                  />
                ))
            : w.activity.slice(0, 3).map((a) => (
                <View key={a.id} style={[s.row, { gap: 13, paddingVertical: 12 }]}>
                  <View
                    style={[s.iconBox, { width: 32, height: 32, backgroundColor: colors.green }]}
                  >
                    <Check size={14} color={colors.text} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[s.text, { fontSize: 12 }]}>{a.title}</Text>
                    <Text style={s.small}>{relativeDate(a.date)}</Text>
                  </View>
                </View>
              ))}
          {!pending.length && !w.activity.length && (
            <Text style={s.muted}>
              Your workspace is ready. Things you do here will appear in your activity.
            </Text>
          )}
        </Card>
      </View>
    </View>
  );
}
function Avatar({ name, index = 0 }: { name: string; index?: number }) {
  return (
    <View
      style={{
        width: 35,
        height: 35,
        borderRadius: 12,
        backgroundColor: [colors.orange, colors.lavender, colors.green, colors.sky][index % 4],
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Text style={{ color: colors.text, fontSize: 11, fontWeight: "500" }}>
        {name
          .split(" ")
          .map((p) => p[0])
          .slice(0, 2)
          .join("")}
      </Text>
    </View>
  );
}
export function AgendaRow({
  event: e,
  index = 0,
  neighbors,
}: {
  event: CalendarEvent;
  index?: number;
  neighbors?: CalendarEvent[];
}) {
  const { open } = useWorkspace();
  return (
    <Pressable
      onPress={() => open({ type: "event", event: e, neighbors })}
      style={[s.row, { gap: 16, paddingVertical: 14 }]}
    >
      <View style={{ width: 65 }}>
        <Text style={[s.text, { fontSize: 11 }]}>
          {e.allDay ? "All day" : timeLabel(e.start, e.timeZone)}
        </Text>
        {!e.allDay && (
          <Text style={[s.small, { fontSize: 10 }]}>{timeLabel(e.end, e.timeZone)}</Text>
        )}
      </View>
      <View
        style={{
          width: 3,
          height: 42,
          borderRadius: 4,
          backgroundColor: ["#BCDAEB", "#C7D6AB", "#D9CDEA"][index % 3],
        }}
      />
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={[s.text, { fontSize: 13, fontWeight: "500" }]}>{e.title}</Text>
        <Text numberOfLines={1} style={[s.small, { fontSize: 11 }]}>
          {e.location || (e.attendees.length ? `${e.attendees.length} attendees` : "Time for you")}
        </Text>
      </View>
      <ChevronRight size={14} color={colors.muted} />
    </Pressable>
  );
}
export function MailScreen() {
  const { workspace: w, api, open } = useWorkspace();
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("all");
  const [drafts, setDrafts] = useState<(EmailDraft & { id: string; createdAt: string })[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    void api
      .request<(EmailDraft & { id: string; createdAt: string })[]>("/api/drafts")
      .then(setDrafts)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [api, w]);
  const items = w.mail.filter(
    (m) =>
      (tab !== "unread" || m.unread) &&
      `${m.sender} ${m.subject} ${m.body}`.toLowerCase().includes(query.toLowerCase()),
  );
  const filteredDrafts = drafts.filter((d) =>
    `${d.to.join(" ")} ${d.subject} ${d.body}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <View style={{ gap: 20 }}>
      <View style={[s.between, { gap: 12, flexWrap: "wrap" }]}>
        <View
          style={[
            s.row,
            {
              gap: 9,
              flex: 1,
              minWidth: 200,
              backgroundColor: "#0E0F11",
              borderWidth: 1,
              borderColor: colors.line,
              borderRadius: 12,
              paddingHorizontal: 14,
            },
          ]}
        >
          <Search size={16} color={colors.muted} />
          <TextInput
            accessibilityLabel="Search mail"
            placeholder="Search your inbox"
            placeholderTextColor={colors.muted}
            value={query}
            onChangeText={setQuery}
            style={{ flex: 1, paddingVertical: 13, fontSize: 13, color: colors.text }}
          />
        </View>
        <Button onPress={() => open({ type: "email" })} primary icon={Plus}>
          Compose
        </Button>
      </View>
      <ErrorNotice error={error} />
      <Card>
        <View style={[s.row, { gap: 10, marginBottom: 15, flexWrap: "wrap" }]}>
          <Button small primary={tab === "all"} onPress={() => setTab("all")}>
            All messages
          </Button>
          <Button small primary={tab === "unread"} onPress={() => setTab("unread")}>
            Unread · {w.mail.filter((m) => m.unread).length}
          </Button>
          <Button small primary={tab === "drafts"} onPress={() => setTab("drafts")}>
            Drafts · {drafts.length}
          </Button>
        </View>
        {tab === "drafts" ? (
          filteredDrafts.length ? (
            filteredDrafts.map((d) => (
              <LinkRow
                key={d.id}
                icon={Mail}
                title={d.subject}
                detail={`To: ${d.to.join(", ")} · saved ${dateLabel(d.createdAt)}`}
                onPress={() => open({ type: "email", draft: d })}
              />
            ))
          ) : (
            <Empty
              icon={Mail}
              title="A fresh page"
              detail="Messages you save as drafts will be here when you’re ready."
            />
          )
        ) : items.length ? (
          items.map((m, i) => (
            <Pressable
              key={m.id}
              onPress={() => open({ type: "mail", mail: m })}
              style={[
                s.row,
                { gap: 15, paddingVertical: 20, borderTopWidth: 1, borderTopColor: colors.line },
              ]}
            >
              <Avatar name={m.sender} index={i} />
              <View style={{ flex: 1, gap: 5 }}>
                <View style={s.between}>
                  <Text style={[s.text, { fontWeight: m.unread ? "600" : "400" }]}>{m.sender}</Text>
                  <Text style={s.small}>{dateLabel(m.date)}</Text>
                </View>
                <Text style={[s.text, { fontWeight: "500", fontSize: 13 }]}>{m.subject}</Text>
                <Text style={s.muted} numberOfLines={1}>
                  {m.body.replace(/\n/g, " ")}
                </Text>
                {!!m.attachments.length && (
                  <View style={[s.row, { gap: 4, marginTop: 2 }]}>
                    <FileText size={12} color={colors.muted} />
                    <Text style={s.small}>
                      {m.attachments.length} attachment{m.attachments.length > 1 ? "s" : ""}
                    </Text>
                  </View>
                )}
              </View>
              {m.unread && (
                <View
                  style={{ width: 6, height: 6, borderRadius: 4, backgroundColor: "#83B5D3" }}
                />
              )}
            </Pressable>
          ))
        ) : (
          <Empty
            icon={Inbox}
            title={query ? "No matching messages" : "Nothing in your inbox"}
            detail={
              query
                ? "Try a different name or subject."
                : `Your HyperCode Mail address is ${w.profile.email}. Mail sent there appears here; you can also connect Google in Connections.`
            }
          />
        )}
      </Card>
    </View>
  );
}
interface CalendarChoice {
  id: string;
  name: string;
  timeZone: string;
  accessRole: string;
}
function plusDays(date: string, days: number) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
export function CalendarScreen() {
  const { workspace: w, api, open } = useWorkspace();
  const [date, setDate] = useState(todayDate());
  const [all, setAll] = useState(false);
  const [calendars, setCalendars] = useState<CalendarChoice[]>([]);
  const [calendarId, setCalendarId] = useState("primary");
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const selected = calendars.find((c) => c.id === calendarId);
  const zone = selected?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const writable = !selected || ["owner", "writer"].includes(selected.accessRole);
  const anchor = new Date(`${date}T12:00:00`);
  const dates = Array.from({ length: 7 }, (_, i) => {
    const day = new Date(anchor);
    day.setDate(anchor.getDate() - anchor.getDay() + i);
    return day;
  });
  useEffect(() => {
    let active = true;
    void api
      .request<CalendarChoice[]>("/api/calendars")
      .then((items) => {
        if (!active) return;
        setCalendars(items);
        setCalendarId((current) =>
          items.some((c) => c.id === current) ? current : items[0]?.id || "primary",
        );
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [api, retry]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void Promise.resolve()
      .then(() => {
        const query = new URLSearchParams({
          calendarId,
          timeMin: zonedInstant(date, "00:00", zone),
          timeMax: zonedInstant(plusDays(date, all ? 30 : 1), "00:00", zone),
        });
        return api.request<CalendarEvent[]>(`/api/calendar/events?${query}`);
      })
      .then((items) => {
        if (active) setEvents(items.sort((a, b) => a.start.localeCompare(b.start)));
      })
      .catch((e) => {
        if (active) {
          setEvents([]);
          setError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, calendarId, date, all, zone, w, retry]);
  function newEvent() {
    open({
      type: "event",
      neighbors: events,
      draft: {
        calendarId,
        title: "",
        start: zonedInstant(date, "09:00", zone),
        end: zonedInstant(date, "10:00", zone),
        allDay: false,
        timeZone: zone,
        location: "",
        description: "",
        attendees: [],
      },
    });
  }
  return (
    <View style={{ gap: 20 }}>
      <View style={[s.between, { gap: 12, flexWrap: "wrap" }]}>
        <View style={[s.row, { gap: 8 }]}>
          <Text style={s.title}>
            {anchor.toLocaleDateString("en-US", { month: "long", year: "numeric" })}
          </Text>
          <IconButton
            icon={ChevronLeft}
            label="Previous week"
            onPress={() => setDate(plusDays(date, -7))}
          />
          <IconButton
            icon={ChevronRight}
            label="Next week"
            onPress={() => setDate(plusDays(date, 7))}
          />
        </View>
        <Button primary icon={Plus} disabled={!writable} onPress={newEvent}>
          New event
        </Button>
      </View>
      {calendars.length > 0 && (
        <View style={{ gap: 9 }}>
          <Text style={s.label}>Your calendars</Text>
          <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
            {calendars.map((c) => (
              <Button
                key={c.id}
                small
                primary={c.id === calendarId}
                onPress={() => setCalendarId(c.id)}
              >
                {c.name}
                {["owner", "writer"].includes(c.accessRole) ? "" : " · read only"}
              </Button>
            ))}
          </View>
        </View>
      )}
      <Card style={{ padding: 12 }}>
        <View style={{ flexDirection: "row", gap: 5 }}>
          {dates.map((day) => {
            const key = localDateTime(
              day.toISOString(),
              Intl.DateTimeFormat().resolvedOptions().timeZone,
            ).date;
            return (
              <Pressable
                key={key}
                onPress={() => {
                  setDate(key);
                  setAll(false);
                }}
                style={{
                  flex: 1,
                  alignItems: "center",
                  paddingVertical: 17,
                  gap: 9,
                  borderRadius: 14,
                  backgroundColor: key === date ? colors.sky : "transparent",
                }}
              >
                <Text style={s.small}>{day.toLocaleDateString("en-US", { weekday: "short" })}</Text>
                <Text
                  style={[
                    s.title,
                    { fontSize: 22, color: key === date ? colors.blueDark : colors.text },
                  ]}
                >
                  {day.getDate()}
                </Text>
                <View
                  style={{
                    height: 4,
                    width: 4,
                    borderRadius: 4,
                    backgroundColor: [...events, ...w.events].some(
                      (e) => e.calendarId === calendarId && eventDate(e) === key,
                    )
                      ? "#8DB6CA"
                      : "transparent",
                  }}
                />
              </Pressable>
            );
          })}
        </View>
      </Card>
      <Card>
        <View style={[s.between, { gap: 10, flexWrap: "wrap" }]}>
          <Text style={s.heading}>
            {all
              ? "The next 30 days"
              : dateLabel(`${date}T12:00:00`, { weekday: "long", month: "long", day: "numeric" })}
          </Text>
          <Button small onPress={() => setAll(!all)}>
            {all ? "Selected day" : "Next 30 days"}
          </Button>
        </View>
        <Text style={[s.small, { marginTop: 7, marginBottom: 13 }]}>
          {selected?.name || "Your calendar"} · {zone}. Events show their own time zone.
        </Text>
        <ErrorNotice error={error} />
        {!!error && (
          <Button small onPress={() => setRetry(retry + 1)}>
            Try again
          </Button>
        )}
        {loading ? (
          <View style={[s.row, { gap: 10, paddingVertical: 35, justifyContent: "center" }]}>
            <ActivityIndicator size="small" color={colors.blueDark} />
            <Text style={s.muted}>Checking your calendar…</Text>
          </View>
        ) : events.length ? (
          events.map((e, i) => (
            <View key={e.id}>
              {all && <Text style={[s.label, { marginTop: 16 }]}>{dateLabel(e.start)}</Text>}
              <AgendaRow event={e} index={i} neighbors={events} />
              <Text style={[s.small, { marginLeft: 84, marginBottom: 8 }]}>{e.timeZone}</Text>
            </View>
          ))
        ) : (
          !error && (
            <Empty
              icon={CalendarDays}
              title="A little open space"
              detail={
                all
                  ? "There’s nothing scheduled for the next 30 days."
                  : "There’s nothing on the calendar for this day."
              }
            >
              {writable && (
                <Button icon={Plus} onPress={newEvent}>
                  Add an event
                </Button>
              )}
            </Empty>
          )
        )}
      </Card>
    </View>
  );
}
export function BrowserScreen() {
  const { workspace: w, api, refresh, open } = useWorkspace();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function create() {
    setError("");
    setBusy(true);
    try {
      const browser = await api.request<BrowserSession>("/api/browsers", { url });
      await refresh();
      setUrl("");
      open({ type: "browser", browser });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 22 }}>
      <Card style={{ backgroundColor: colors.sky }}>
        <View style={[s.row, { gap: 12, marginBottom: 15 }]}>
          <Globe2 size={22} color={colors.blueDark} />
          <View>
            <Text style={s.heading}>A place for your open tabs</Text>
            <Text style={s.muted}>Browse in a private, persistent workspace session.</Text>
          </View>
        </View>
        <View style={[s.row, { gap: 10 }]}>
          <TextInput
            accessibilityLabel="Website address"
            value={url}
            onChangeText={setUrl}
            onSubmitEditing={() => void create()}
            autoCapitalize="none"
            placeholder="https://example.com"
            placeholderTextColor={colors.muted}
            style={[s.input, { flex: 1 }]}
          />
          <Button
            primary
            icon={Plus}
            busy={busy}
            disabled={!url.trim()}
            onPress={() => void create()}
          >
            Open session
          </Button>
        </View>
        <ErrorNotice error={error} />
      </Card>
      <Card>
        <SectionHeading title="Browser sessions" />
        {w.browsers.length ? (
          w.browsers.map((b) => (
            <Pressable
              key={b.id}
              accessibilityRole="button"
              accessibilityLabel={`Open browser session: ${b.title || b.url}`}
              onPress={() => open({ type: "browser", browser: b })}
              style={{
                borderTopWidth: 1,
                borderTopColor: colors.line,
                paddingVertical: 20,
                gap: 12,
              }}
            >
              <View style={[s.row, { gap: 14 }]}>
                <View style={s.iconBox}>
                  <Globe2 size={20} color={colors.blueDark} />
                </View>
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={s.heading}>{b.title || "Browser session"}</Text>
                  <Text style={s.muted} numberOfLines={1}>
                    {b.url}
                  </Text>
                </View>
                <Chip tint={b.status === "active" ? colors.green : colors.canvas}>{b.status}</Chip>
                <ArrowUpRight size={17} color={colors.muted} />
              </View>
              {!!b.previewUrl && (
                <Image
                  source={{ uri: api.url(b.previewUrl) }}
                  resizeMode="cover"
                  style={{
                    height: 180,
                    width: "100%",
                    borderRadius: 12,
                    backgroundColor: colors.canvas,
                  }}
                />
              )}
            </Pressable>
          ))
        ) : (
          <Empty
            icon={Globe2}
            title="Start with a website"
            detail="Open a session above to keep your browsing together. Live previews appear when the browser worker is configured."
          />
        )}
      </Card>
    </View>
  );
}
export function FilesScreen() {
  const { workspace: w, api, refresh, open, notify } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function importAsset(asset: {
    uri: string;
    name: string;
    mimeType: string;
    file?: File;
  }) {
    if (Platform.OS === "web") {
      const form = new FormData();
      const blob = asset.file ?? (await (await fetch(asset.uri)).blob());
      form.append("file", blob, asset.name);
      return api.request<Artifact>("/api/files", form, "POST", 180_000);
    }
    const result = await FileSystem.uploadAsync(api.url("/api/files"), asset.uri, {
      httpMethod: "POST",
      uploadType: FileSystem.FileSystemUploadType.MULTIPART,
      fieldName: "file",
      mimeType: asset.mimeType || "application/octet-stream",
      headers: { Authorization: `Bearer ${api.token}` },
    });
    const payload = JSON.parse(result.body) as Artifact & { error?: string };
    if (result.status < 200 || result.status >= 300)
      throw new Error(payload.error || "Could not import this file.");
    return payload;
  }
  async function pickFile() {
    setError("");
    setBusy(true);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: "*/*",
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (result.canceled) return;
      const imported: Artifact[] = [];
      for (const file of result.assets.slice(0, 5))
        imported.push(
          await importAsset({
            uri: file.uri,
            name: file.name,
            mimeType: file.mimeType || "application/octet-stream",
            file: file.file,
          }),
        );
      await refresh();
      if (imported.length === 1) open({ type: "file", file: imported[0] });
      else notify(`${imported.length} files added to Files.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function addPhoto() {
    setError("");
    setBusy(true);
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted)
        throw new Error("Photo access is off. Enable it in Settings to add photos.");
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: true,
        selectionLimit: 5,
        quality: 0.7,
      });
      if (result.canceled) return;
      const imported: Artifact[] = [];
      for (const [index, file] of result.assets.entries())
        imported.push(
          await importAsset({
            uri: file.uri,
            name: file.fileName || `photo-${Date.now()}-${index + 1}.jpg`,
            mimeType: file.mimeType || "image/jpeg",
            file: file.file,
          }),
        );
      await refresh();
      if (imported.length === 1) open({ type: "file", file: imported[0] });
      else notify(`${imported.length} photos added to Files.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 20 }}>
      <View style={[s.between, { gap: 10, flexWrap: "wrap" }]}>
        <Text style={[s.muted, { flex: 1, minWidth: 180, marginRight: 15 }]}>
          Documents, photos and files, with a little room to work.
        </Text>
        <View style={[s.row, { gap: 8, flexShrink: 0, flexWrap: "wrap" }]}>
          <Button small icon={ImageIcon} busy={busy} onPress={() => void addPhoto()}>
            Add photo
          </Button>
          <Button primary small icon={Upload} busy={busy} onPress={() => void pickFile()}>
            Add file
          </Button>
        </View>
      </View>
      <ErrorNotice error={error} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 18 }}>
        {w.files.map((f) => (
          <Pressable
            key={f.id}
            accessibilityRole="button"
            accessibilityLabel={`Open file: ${f.name}`}
            onPress={() => open({ type: "file", file: f })}
            style={{ flexGrow: 1, flexBasis: 250, maxWidth: 430 }}
          >
            <Card style={{ padding: 0, overflow: "hidden" }}>
              <View
                style={{
                  height: 175,
                  backgroundColor: "#EDEFEA",
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                {f.mimeType.startsWith("image/") ? (
                  <Image
                    source={{ uri: f.url }}
                    resizeMode="cover"
                    style={{ height: 175, width: "100%" }}
                  />
                ) : f.mimeType === "application/pdf" ? (
                  <View
                    style={{
                      width: 93,
                      height: 121,
                      borderRadius: 5,
                      backgroundColor: "#0E0F11",
                      padding: 14,
                      transform: [{ rotate: "-4deg" }],
                      borderWidth: 1,
                      borderColor: "#DDE3DD",
                    }}
                  >
                    <View style={[s.row, { gap: 5, marginBottom: 15 }]}>
                      <FileText size={13} color={colors.blueDark} />
                      <Text style={{ fontSize: 7, color: colors.blueDark }}>DOCUMENT</Text>
                    </View>
                    {[100, 75, 90, 95, 60].map((width, i) => (
                      <View
                        key={width}
                        style={{
                          height: 3,
                          backgroundColor: i === 0 ? "#A4BED0" : "#E3E7E3",
                          width: `${width}%`,
                          marginBottom: 7,
                          borderRadius: 3,
                        }}
                      />
                    ))}
                  </View>
                ) : (
                  <View style={{ alignItems: "center", gap: 8 }}>
                    <FileText size={42} color={colors.blueDark} />
                    <Text style={s.small}>{f.mimeType || "File"}</Text>
                  </View>
                )}
                <View style={{ position: "absolute", bottom: 12, right: 14 }}>
                  <Chip>
                    {f.previewUrl
                      ? "WEB"
                      : f.mimeType.startsWith("image/")
                        ? "IMAGE"
                        : f.mimeType === "application/pdf"
                          ? "PDF"
                          : "FILE"}
                  </Chip>
                </View>
              </View>
              <View style={{ padding: 21, gap: 6 }}>
                <Text numberOfLines={1} style={[s.heading, { fontSize: 14 }]}>
                  {f.name}
                </Text>
                <Text style={s.small}>
                  {f.mimeType.startsWith("image/") || f.mimeType !== "application/pdf"
                    ? `${Math.max(1, Math.round(f.size / 1024))} KB`
                    : `${f.pageCount} ${f.pageCount === 1 ? "page" : "pages"} · ${Math.max(1, Math.round(f.size / 1024))} KB`}
                </Text>
                <View style={[s.between, { marginTop: 9 }]}>
                  <Chip>{f.source}</Chip>
                  <Text style={s.small}>{dateLabel(f.createdAt)}</Text>
                </View>
              </View>
            </Card>
          </Pressable>
        ))}
      </View>
      {!!w.sites?.length && (
        <View style={{ gap: 12 }}>
          <SectionHeading title="Published sites" />
          {w.sites.map((site) => (
            <Card key={site.id} style={{ gap: 10 }}>
              <View style={[s.between, { gap: 10, flexWrap: "wrap" }]}>
                <View style={{ flex: 1, gap: 3, minWidth: 160 }}>
                  <Text style={s.heading}>{site.name}</Text>
                  <Text style={s.small}>
                    {site.versions.length} version{site.versions.length === 1 ? "" : "s"} ·{" "}
                    {site.entry}
                  </Text>
                </View>
                <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
                  <Button small onPress={() => open({ type: "site", siteId: site.id })}>
                    Versions
                  </Button>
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
                </View>
              </View>
              {site.versions.length > 1 &&
                site.versions.slice(0, 4).map((version) => (
                  <View
                    key={version.id}
                    style={[
                      s.between,
                      {
                        gap: 8,
                        paddingTop: 8,
                        borderTopWidth: 1,
                        borderTopColor: colors.line,
                      },
                    ]}
                  >
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text numberOfLines={1} style={s.small}>
                        {version.id === site.activeVersionId ? "Active · " : ""}
                        {version.note || dateLabel(version.createdAt)}
                      </Text>
                      {version.changes && (
                        <Text style={s.small}>
                          {version.changes.filesChanged} file
                          {version.changes.filesChanged === 1 ? "" : "s"} changed
                          {version.changes.additions ? ` · +${version.changes.additions}` : ""}
                          {version.changes.deletions ? ` · −${version.changes.deletions}` : ""}
                        </Text>
                      )}
                    </View>
                    {version.id !== site.activeVersionId && (
                      <Button
                        small
                        onPress={() => {
                          void api
                            .request(`/api/sites/${site.id}/rollback`, {
                              versionId: version.id,
                            })
                            .then(() => refresh())
                            .then(() => notify(`Restored ${site.name}`))
                            .catch((e) =>
                              setError(e instanceof Error ? e.message : String(e)),
                            );
                        }}
                      >
                        Restore
                      </Button>
                    )}
                  </View>
                ))}
            </Card>
          ))}
        </View>
      )}
      {!w.files.length && (
        <Card>
          <Empty
            icon={FileText}
            title="Your files live here"
            detail="Add a photo, PDF or any file to send it in chat, read it, or share a copy."
          />
        </Card>
      )}
    </View>
  );
}
export function ActivityScreen() {
  const { workspace: w, open } = useWorkspace();
  const [filter, setFilter] = useState("all");
  const pending = w.actions.filter((a) => a.status === "awaiting_review");
  const actions = w.actions.filter((a) => filter === "all" || a.status === "awaiting_review");
  return (
    <View style={{ gap: 20 }}>
      <View style={[s.row, { gap: 10 }]}>
        <Button small primary={filter === "all"} onPress={() => setFilter("all")}>
          All activity
        </Button>
        <Button small primary={filter === "review"} onPress={() => setFilter("review")}>
          Needs review · {pending.length}
        </Button>
      </View>
      {actions.length > 0 && (
        <Card>
          <SectionHeading title="Your actions" />
          {actions.map((a) => (
            <Pressable
              key={a.id}
              onPress={() => open({ type: "review", action: a })}
              style={[
                s.row,
                { gap: 15, paddingVertical: 17, borderTopWidth: 1, borderTopColor: colors.line },
              ]}
            >
              <View
                style={[
                  s.iconBox,
                  {
                    backgroundColor:
                      a.status === "awaiting_review" ? colors.lavender : colors.green,
                  },
                ]}
              >
                {a.status === "awaiting_review" ? (
                  <ShieldCheck size={18} color={colors.text} />
                ) : (
                  <CheckCheck size={18} color={colors.text} />
                )}
              </View>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={s.text}>{a.title}</Text>
                <Text style={s.small}>{relativeDate(a.createdAt)}</Text>
              </View>
              <Chip
                tint={
                  a.status === "failed"
                    ? "#FBEFED"
                    : a.status === "awaiting_review"
                      ? colors.lavender
                      : colors.canvas
                }
              >
                {a.status.replace(/_/g, " ")}
              </Chip>
              <ChevronRight size={16} color={colors.muted} />
            </Pressable>
          ))}
        </Card>
      )}
      {filter === "all" && (
        <Card>
          <SectionHeading title="Workspace timeline" />
          {w.activity.length ? (
            w.activity.map((a, i) => (
              <View
                key={a.id}
                style={[
                  s.row,
                  {
                    alignItems: "flex-start",
                    gap: 17,
                    paddingVertical: 18,
                    borderTopWidth: i ? 1 : 0,
                    borderTopColor: colors.line,
                  },
                ]}
              >
                <View
                  style={[s.iconBox, { height: 34, width: 34, backgroundColor: colors.canvas }]}
                >
                  <Clock3 size={16} color={colors.muted} />
                </View>
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={s.text}>{a.title}</Text>
                  <Text style={s.muted}>{resultSummary(a.detail)}</Text>
                  <Text style={s.small}>
                    {dateLabel(a.date)} · {timeLabel(a.date)}
                  </Text>
                </View>
                <Chip>{a.status}</Chip>
              </View>
            ))
          ) : (
            <Empty
              icon={Clock3}
              title="The beginning of something lighter"
              detail="Your actions and their results will be recorded here."
            />
          )}
        </Card>
      )}
      {filter === "review" && !actions.length && (
        <Card>
          <Empty
            icon={ShieldCheck}
            title="You’re all caught up"
            detail="When an email or calendar change needs your approval, it will appear here."
          />
        </Card>
      )}
    </View>
  );
}
function formatStorageBytes(value: number) {
  if (value >= 1024 ** 3) {
    const amount = value / 1024 ** 3;
    return `${Number.isInteger(amount) ? amount : amount.toFixed(1)} GB`;
  }
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

/** 账户与用量：数据来自 /api/account（与计量同源，不另记一套账） */
function AccountCard() {
  const { api } = useWorkspace();
  const [account, setAccount] = useState<{
    plan: string;
    used: { requests: number; tokens: number };
    limits: { requests: number; tokens: number };
    remaining: { requests: number; tokens: number };
    storage?: { usedBytes: number; limitBytes: number; exceeded: boolean };
    voice?: {
      usedSeconds: number;
      limitSeconds: number;
      remainingSeconds: number;
      usedRequests?: number;
      exceeded: boolean;
    };
    periodEnd: string;
    exceeded: boolean;
    upgradeUrl: string;
    billingPortalUrl: string;
  } | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [proPrice, setProPrice] = useState("");
  const [iapBusy, setIapBusy] = useState(false);
  const [iapChecking, setIapChecking] = useState(Platform.OS === "ios");
  const [iapError, setIapError] = useState("");
  const [iapNotice, setIapNotice] = useState("");
  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setAccount((await api.request("/api/account")) as never);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
  }, [api]);
  const loadProduct = useCallback(async () => {
    if (Platform.OS !== "ios") return;
    setIapChecking(true);
    setIapError("");
    try {
      const product = await loadProProduct();
      setProPrice(product?.displayPrice ?? "");
      if (!product) setIapError("Couldn’t load the subscription from the App Store. Tap to retry.");
    } catch (e) {
      setProPrice("");
      setIapError(e instanceof Error ? e.message : String(e));
    } finally {
      setIapChecking(false);
    }
  }, []);
  const subscribe = async () => {
    setIapBusy(true);
    setIapError("");
    setIapNotice("");
    try {
      const { purchase, signedTransaction } = await buyPro();
      await syncPurchase(api, signedTransaction);
      await finishPurchase(purchase);
      setIapNotice("Subscription active. Thank you!");
      await load();
    } catch (e) {
      setIapError(e instanceof Error ? e.message : String(e));
    } finally {
      setIapBusy(false);
    }
  };
  const restore = async () => {
    setIapBusy(true);
    setIapError("");
    setIapNotice("");
    try {
      const count = await restorePro(api);
      await load();
      setIapNotice(count ? "Subscription restored." : "No active subscription found.");
    } catch (e) {
      setIapError(e instanceof Error ? e.message : String(e));
    } finally {
      setIapBusy(false);
    }
  };
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    void loadProduct();
  }, [loadProduct]);
  useEffect(() => {
    // Refresh the plan when the person returns, and sync any renewal or restore
    // that StoreKit delivered while the app was in the background.
    const listener = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      if (Platform.OS === "ios") {
        if (!proPrice) void loadProduct();
        void restorePro(api)
          .catch(() => {})
          .finally(() => void load());
      } else {
        void load();
      }
    });
    return () => listener.remove();
  }, [api, load, loadProduct, proPrice]);
  const pct =
    account && account.limits.requests > 0
      ? Math.min(100, Math.round((account.used.requests / account.limits.requests) * 100))
      : 0;
  return (
    <View style={{ gap: 8 }}>
      <Text style={[s.small, { marginLeft: 12 }]}>Plan and usage</Text>
      <View style={{ padding: 16, borderRadius: 22, backgroundColor: colors.card, gap: 12 }}>
        <View style={s.between}>
          <Text style={{ color: colors.text, fontSize: 16, fontWeight: "700" }}>
            {account ? (account.plan === "paid" ? "Paid plan" : "Free plan") : "Loading..."}
          </Text>
          {account?.exceeded ? (
            <Text style={{ color: colors.danger, fontSize: 12, fontWeight: "700" }}>Limit reached</Text>
          ) : null}
        </View>
        {account ? (
          <>
            <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.line, overflow: "hidden" }}>
              <View style={{ width: `${pct}%`, height: 6, backgroundColor: colors.blueDark }} />
            </View>
            <Text style={s.muted}>
              {account.used.requests} / {account.limits.requests} chats this month
            </Text>
            <Text style={s.small}>
              {Math.round(account.used.tokens / 1000)}k / {Math.round(account.limits.tokens / 1000)}k tokens
              {" · "}resets {new Date(account.periodEnd).toLocaleDateString()}
            </Text>
            {account.storage ? (
              <Text style={s.muted}>
                Files storage: {formatStorageBytes(account.storage.usedBytes)} /{" "}
                {formatStorageBytes(account.storage.limitBytes)}
                {account.storage.exceeded ? " · limit reached" : ""}
              </Text>
            ) : null}
            {account.voice ? (
              <Text style={s.muted}>
                Voice dictation: {Math.round(account.voice.usedSeconds)} / {Math.round(account.voice.limitSeconds)} seconds this month
                {account.voice.exceeded ? " · limit reached" : ""}
              </Text>
            ) : null}
            {Platform.OS === "ios" ? (
              account.plan === "paid" ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    void Linking.openURL("https://apps.apple.com/account/subscriptions")
                  }
                  style={{ alignItems: "center", paddingVertical: 8 }}
                >
                  <Text style={[s.small, { color: colors.blueDark }]}>Manage subscription</Text>
                </Pressable>
              ) : (
                <View style={{ gap: 10 }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Subscribe to HyperCode Pro"
                    disabled={iapBusy || iapChecking || !proPrice}
                    onPress={() => void subscribe()}
                    style={{
                      backgroundColor: colors.blue,
                      borderRadius: 14,
                      paddingVertical: 12,
                      alignItems: "center",
                      opacity: iapBusy || iapChecking || !proPrice ? 0.6 : 1,
                    }}
                  >
                    <Text style={{ color: colors.text, fontWeight: "700" }}>
                      {iapBusy
                        ? "Opening the App Store…"
                        : iapChecking
                          ? "Checking App Store…"
                          : proPrice
                            ? `Subscribe · ${proPrice}/month`
                            : "Subscription unavailable"}
                    </Text>
                  </Pressable>
                  {!proPrice && !iapChecking ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Retry loading the subscription"
                      onPress={() => void loadProduct()}
                      style={{ alignItems: "center", paddingVertical: 4 }}
                    >
                      <Text style={[s.small, { color: colors.blueDark }]}>Tap to retry</Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Restore purchases"
                    disabled={iapBusy}
                    onPress={() => void restore()}
                    style={{ alignItems: "center", paddingVertical: 4 }}
                  >
                    <Text style={[s.small, { color: colors.blueDark }]}>Restore purchases</Text>
                  </Pressable>
                  <Text style={[s.small, { color: colors.muted }]}>
                    Payment will be charged to your Apple ID account at confirmation. The
                    subscription renews automatically unless canceled at least 24 hours before
                    the end of the current period. Manage or cancel in App Store account
                    settings.
                  </Text>
                </View>
              )
            ) : account.upgradeUrl || (account.plan === "paid" && account.billingPortalUrl) ? (
              <View style={{ gap: 10 }}>
                {account.plan === "paid" && account.billingPortalUrl ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Manage subscription"
                    onPress={() => {
                      setError("");
                      void Linking.openURL(account.billingPortalUrl as string).catch((e) =>
                        setError(
                          e instanceof Error
                            ? `Could not open billing: ${e.message}`
                            : "Could not open billing.",
                        ),
                      );
                    }}
                    style={{
                      backgroundColor: colors.card,
                      borderWidth: 1,
                      borderColor: colors.line,
                      borderRadius: 14,
                      paddingVertical: 12,
                      alignItems: "center",
                    }}
                  >
                    <Text style={{ color: colors.text, fontWeight: "700" }}>
                      Manage subscription
                    </Text>
                  </Pressable>
                ) : null}
                {account.upgradeUrl ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setError("");
                      void Linking.openURL(account.upgradeUrl).catch((e) =>
                        setError(
                          e instanceof Error
                            ? `Could not open the upgrade page: ${e.message}`
                            : "Could not open the upgrade page.",
                        ),
                      );
                    }}
                    style={{ backgroundColor: colors.blue, borderRadius: 14, paddingVertical: 12, alignItems: "center" }}
                  >
                    <Text style={{ color: colors.text, fontWeight: "700" }}>Upgrade / top up</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {iapNotice ? (
              <Text style={[s.small, { color: colors.blueDark, textAlign: "center" }]}>
                {iapNotice}
              </Text>
            ) : null}
            {iapError ? (
              <Text style={[s.small, { color: colors.danger, textAlign: "center" }]}>
                {iapError}
              </Text>
            ) : null}
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "center",
                gap: 14,
                paddingTop: 4,
              }}
            >
              <Pressable
                accessibilityRole="link"
                accessibilityLabel="Terms of Use (EULA)"
                onPress={() =>
                  void Linking.openURL(
                    "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/",
                  ).catch((e) =>
                    setError(e instanceof Error ? e.message : "Could not open Terms of Use."),
                  )
                }
              >
                <Text style={[s.small, { color: colors.blueDark }]}>Terms of Use (EULA)</Text>
              </Pressable>
              <Pressable
                accessibilityRole="link"
                accessibilityLabel="Privacy Policy"
                onPress={() =>
                  void Linking.openURL("https://awareliquid.ai/hypercode-privacy").catch((e) =>
                    setError(e instanceof Error ? e.message : "Could not open Privacy Policy."),
                  )
                }
              >
                <Text style={[s.small, { color: colors.blueDark }]}>Privacy Policy</Text>
              </Pressable>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Refresh plan and usage"
              disabled={refreshing}
              onPress={() => void load()}
              style={{ alignItems: "center", paddingVertical: 6, opacity: refreshing ? 0.5 : 1 }}
            >
              <Text style={s.small}>
                {refreshing ? "Checking your plan…" : "Already upgraded? Tap to refresh"}
              </Text>
            </Pressable>
          </>
        ) : (
          <Text style={s.muted}>{error || "Loading account..."}</Text>
        )}
        {account && error ? <Text style={[s.small, { color: colors.danger }]}>{error}</Text> : null}
      </View>
    </View>
  );
}

function DeleteAccountCard() {
  const { api, email, provisionUrl, serverUrl, disconnect, refresh } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [accountEmail, setAccountEmail] = useState(email ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [bundleBusy, setBundleBusy] = useState(false);
  const [bundleNotice, setBundleNotice] = useState("");
  const [error, setError] = useState("");

  // Older saved sessions predate `provisionUrl`; a shared workspace URL still
  // tells us which provisioning origin issued it.
  const origin =
    provisionUrl ??
    (() => {
      try {
        const parsed = new URL(serverUrl);
        return parsed.pathname.replace(/\/+$/, "") === "/shared" ? parsed.origin : undefined;
      } catch {
        return undefined;
      }
    })();

  const remove = async () => {
    if (!origin) return;
    const address = accountEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError("Enter the email address for this account.");
      return;
    }
    if (!password) {
      setError("Enter your password.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`${origin}/provision/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: address, password }),
      });
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(data.error || "Could not delete the account.");
      setPassword("");
      setOpen(false);
      disconnect();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const exportData = async () => {
    setExporting(true);
    setError("");
    try {
      const data = await api.request<Record<string, unknown>>("/api/account/export");
      const text = JSON.stringify(data, null, 2);
      if (Platform.OS === "web") {
        const href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = href;
        link.download = `hypercode-export-${Date.now()}.json`;
        link.click();
        URL.revokeObjectURL(href);
        return;
      }
      const target = `${FileSystem.cacheDirectory}hypercode-export-${Date.now()}.json`;
      await FileSystem.writeAsStringAsync(target, text);
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(target, {
          mimeType: "application/json",
          dialogTitle: "Export HyperCode data",
        });
      } else {
        setError(`Export saved to ${target}`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  const exportBundle = async () => {
    setBundleBusy(true);
    setError("");
    setBundleNotice("");
    try {
      const filename = `hypercode-files-${Date.now()}.tar.gz`;
      if (Platform.OS === "web") {
        const response = await fetch(api.url("/api/account/export/bundle"), {
          headers: { Authorization: `Bearer ${api.token}` },
        });
        if (!response.ok) {
          const payload = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(payload.error || `Export failed (${response.status})`);
        }
        const href = URL.createObjectURL(await response.blob());
        const link = document.createElement("a");
        link.href = href;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(href);
        return;
      }
      const target = `${FileSystem.cacheDirectory}${filename}`;
      const result = await FileSystem.downloadAsync(api.url("/api/account/export/bundle"), target, {
        headers: { Authorization: `Bearer ${api.token}` },
      });
      if (result.status < 200 || result.status >= 300) throw new Error("Export failed");
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(target, {
          mimeType: "application/gzip",
          dialogTitle: "Export HyperCode files",
        });
      } else {
        setBundleNotice(`Export saved to ${target}`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBundleBusy(false);
    }
  };

  const importBundle = async () => {
    setBundleBusy(true);
    setError("");
    setBundleNotice("");
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ["application/gzip", "application/x-gzip", "application/octet-stream", "*/*"],
        copyToCacheDirectory: true,
      });
      if (picked.canceled) return;
      const asset = picked.assets[0];
      let payload: { files?: number; error?: string } = {};
      if (Platform.OS === "web") {
        const bundle = asset.file ?? (await (await fetch(asset.uri)).blob());
        const response = await fetch(api.url("/api/account/import/bundle"), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${api.token}`,
            "Content-Type": "application/gzip",
          },
          body: bundle,
        });
        payload = (await response.json().catch(() => ({}))) as { files?: number; error?: string };
        if (!response.ok) {
          throw new Error(payload.error || `Import failed (${response.status})`);
        }
      } else {
        const result = await FileSystem.uploadAsync(
          api.url("/api/account/import/bundle"),
          asset.uri,
          {
            httpMethod: "POST",
            uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
            headers: {
              Authorization: `Bearer ${api.token}`,
              "Content-Type": "application/gzip",
            },
          },
        );
        payload = JSON.parse(result.body || "{}") as { files?: number; error?: string };
        if (result.status < 200 || result.status >= 300) {
          throw new Error(payload.error || "Import failed");
        }
      }
      setBundleNotice(`Imported ${payload.files ?? 0} file(s).`);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBundleBusy(false);
    }
  };

  return (
    <View style={{ gap: 8 }}>
      <Text style={[s.small, { marginLeft: 12 }]}>Account</Text>
      <View style={{ paddingHorizontal: 16, borderRadius: 23, backgroundColor: colors.card }}>
        <View style={[s.row, { minHeight: 61, gap: 12 }]}>
          <View style={{ flex: 1 }}>
            <Text style={s.text}>{email || "Cloud workspace"}</Text>
            <Text style={s.small}>Signed in on this phone</Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Sign out"
          onPress={() => {
            setOpen(false);
            disconnect();
          }}
          style={[s.row, { minHeight: 54, borderTopWidth: 1, borderTopColor: colors.line }]}
        >
          <Text style={[s.text, { flex: 1 }]}>Sign out</Text>
          <ChevronRight size={18} color="#A4A7AA" />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Export my data"
          disabled={exporting}
          onPress={() => void exportData()}
          style={[s.row, { minHeight: 54, borderTopWidth: 1, borderTopColor: colors.line }]}
        >
          <Text style={[s.text, { flex: 1 }]}>
            {exporting ? "Preparing export..." : "Export my data"}
          </Text>
          <ChevronRight size={18} color="#A4A7AA" />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Export files bundle"
          disabled={bundleBusy}
          onPress={() => void exportBundle()}
          style={[s.row, { minHeight: 54, borderTopWidth: 1, borderTopColor: colors.line }]}
        >
          <Text style={[s.text, { flex: 1 }]}>
            {bundleBusy ? "Working..." : "Export files bundle (.tar.gz)"}
          </Text>
          <ChevronRight size={18} color="#A4A7AA" />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Import files bundle"
          disabled={bundleBusy}
          onPress={() => void importBundle()}
          style={[s.row, { minHeight: 54, borderTopWidth: 1, borderTopColor: colors.line }]}
        >
          <Text style={[s.text, { flex: 1 }]}>
            {bundleBusy ? "Working..." : "Import files bundle (.tar.gz)"}
          </Text>
          <ChevronRight size={18} color="#A4A7AA" />
        </Pressable>
        {origin && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Delete account"
            onPress={() => {
              setError("");
              setOpen(true);
            }}
            style={[s.row, { minHeight: 54, borderTopWidth: 1, borderTopColor: colors.line }]}
          >
            <Text style={{ color: colors.danger, fontWeight: "600", flex: 1 }}>Delete account</Text>
            <ChevronRight size={18} color="#A4A7AA" />
          </Pressable>
        )}
      </View>
      {error ? (
        <Text style={[s.small, { color: colors.danger, marginHorizontal: 12 }]}>{error}</Text>
      ) : null}
      {bundleNotice ? (
        <Text style={[s.small, { color: colors.blueDark, marginHorizontal: 12 }]}>
          {bundleNotice}
        </Text>
      ) : null}
      {open && (
        <Sheet
          title="Delete account"
          subtitle="This permanently removes your workspace, chats, files and mailbox."
          onClose={() => {
            if (busy) return;
            setOpen(false);
            setPassword("");
            setError("");
          }}
        >
          <ErrorNotice error={error} />
          <Text style={s.muted}>This cannot be undone. Enter your password to confirm.</Text>
          <Text style={s.small}>
            If you have a paid plan, cancel it in the App Store or your billing provider first.
            Deleting the account does not automatically cancel the subscription.
          </Text>
          {!email && (
            <Field
              label="Account email"
              value={accountEmail}
              onChangeText={setAccountEmail}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              textContentType="emailAddress"
              placeholder="you@example.com"
            />
          )}
          <Field
            label="Password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="password"
            placeholder="Your password"
          />
          <Button danger busy={busy} onPress={() => void remove()}>
            Delete forever
          </Button>
        </Sheet>
      )}
    </View>
  );
}

function LegalLinks() {
  const links = [
    { label: "Privacy Policy", url: "https://awareliquid.ai/hypercode-privacy" },
    { label: "Terms of Use", url: "https://awareliquid.ai/hypercode-terms" },
    { label: "Help & support", url: "mailto:support@awareliquid.ai" },
  ];
  return (
    <View style={{ gap: 8 }}>
      <Text style={[s.small, { marginLeft: 12 }]}>Legal</Text>
      <View style={{ paddingHorizontal: 16, borderRadius: 23, backgroundColor: colors.card }}>
        {links.map((link, index) => (
          <Pressable
            key={link.label}
            accessibilityRole="link"
            accessibilityLabel={link.label}
            onPress={() => void Linking.openURL(link.url)}
            style={[
              s.row,
              {
                minHeight: 54,
                borderBottomWidth: index < links.length - 1 ? 1 : 0,
                borderBottomColor: colors.line,
              },
            ]}
          >
            <Text style={[s.text, { flex: 1 }]}>{link.label}</Text>
            <ArrowUpRight size={18} color="#A4A7AA" />
          </Pressable>
        ))}
      </View>
    </View>
  );
}

export function ConnectionsScreen({ query = "" }: { query?: string }) {
  const { workspace: w, api, refresh, notify, open } = useWorkspace();
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function connect(capability: "read" | "write") {
    setBusy(true);
    setError("");
    // Opened inside the click gesture on purpose: the auth URL only exists after the await
    // below, and a window opened outside the gesture is what popup blockers swallow.
    const popup = Platform.OS === "web" ? window.open("about:blank", "hypercode-google") : null;
    try {
      const result = await api.request<{ url: string | null; connected?: boolean }>(
        "/api/google/connect",
        { capability },
      );
      if (result.url) {
        if (popup) {
          popup.location.href = result.url;
          const connected = await waitForGoogleHandback(popup);
          await refresh();
          notify(connected ? "Google is connected." : "Google sign-in was cancelled.");
        } else {
          await Linking.openURL(result.url);
          notify("Finish connecting in your browser, then refresh your workspace.");
        }
      } else {
        await refresh();
        notify(
          w.mode === "sample"
            ? "Demo mailbox and calendar are ready — no real Google account was contacted."
            : "Local Google data is ready.",
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function disconnect() {
    setBusy(true);
    setError("");
    try {
      await api.request("/api/google/disconnect", {});
      await refresh();
      notify("Google disconnected.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const google = w.connections.find((c) => c.id === "google");
  const connected = google?.status === "connected" || google?.status === "sample";
  const mailbox = w.connections.find((c) => c.id === "mail");
  const awareness = w.connections.find((c) => c.id === "awareness");
  const mdhub = w.connections.find((c) => c.id === "mdhub");
  const github = w.connections.find((c) => c.id === "github");
  const rows = [
    {
      id: "mail",
      name: "HyperCode Mail",
      icon: Inbox,
      color: "#19A974",
      connected: mailbox?.status === "connected",
      group: "mail",
    },
    {
      id: "awareness",
      name: "Awareness",
      icon: Database,
      color: "#6C5CE7",
      connected: awareness?.status === "connected",
      group: "awareness",
    },
    {
      id: "mdhub",
      name: "MDHUB",
      icon: Database,
      color: "#0B7285",
      connected: mdhub?.status === "connected",
      group: "mdhub",
    },
    {
      id: "github",
      name: "GitHub",
      icon: GitBranch,
      color: "#24292F",
      connected: github?.status === "connected",
      group: "github",
    },
    { id: "gmail", name: "Gmail", icon: Mail, color: "#EA5B4D", connected, group: "google" },
    {
      id: "calendar",
      name: "Google Calendar",
      icon: CalendarDays,
      color: "#4285F4",
      connected,
      group: "google",
    },
    {
      id: "browser",
      name: "Agent computer",
      icon: Globe2,
      color: "#1987CF",
      connected: w.connections.some((c) => c.id === "browser" && c.status === "connected"),
      group: "browser",
    },
    {
      id: "openbot",
      name: "OpenBot",
      icon: Sparkles,
      color: "#6866A6",
      connected: false,
      group: "openbot",
    },
  ]
    .filter((row) => `${row.name} ${row.group}`.toLowerCase().includes(query.toLowerCase()))
    .filter((row) => row.id !== "browser" || w.computerEnabled !== false);
  return (
    <View style={{ gap: 22 }}>
      <AccountCard />
      <DeleteAccountCard />
      <LegalLinks />
      {[true, false].map((isConnected) => {
        const group = rows.filter((row) => row.connected === isConnected);
        if (!group.length) return null;
        return (
          <View key={String(isConnected)} style={{ gap: 8 }}>
            <Text style={[s.small, { marginLeft: 12 }]}>
              {isConnected
                ? w.mode === "sample"
                  ? "Your connections"
                  : "Connected"
                : "Available integrations"}
            </Text>
            <View style={{ paddingHorizontal: 16, borderRadius: 23, backgroundColor: "#1A1D21" }}>
              {group.map((row, index) => (
                <Pressable
                  key={row.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Manage ${row.name}`}
                  onPress={() =>
                    row.group === "browser" ? open({ type: "computer" }) : setSelected(row.group)
                  }
                  style={[
                    s.row,
                    {
                      gap: 14,
                      minHeight: 61,
                      borderBottomWidth: index < group.length - 1 ? 1 : 0,
                      borderBottomColor: "#E5E7E9",
                    },
                  ]}
                >
                  <View
                    style={{
                      width: 29,
                      height: 29,
                      borderRadius: 7,
                      backgroundColor: "#0E0F11",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <row.icon size={23} color={row.color} />
                  </View>
                  <Text style={[s.text, { flex: 1 }]}>{row.name}</Text>
                  {row.connected && row.group === "google" && w.mode === "sample" && (
                    <Text style={s.small}>Local data</Text>
                  )}
                  {row.connected ? (
                    <ChevronRight size={18} color="#A4A7AA" />
                  ) : (
                    <Text
                      style={{
                        fontSize: 13,
                        color: row.group === "google" ? colors.blueDark : colors.muted,
                      }}
                    >
                      {row.group === "google" ? "Connect" : "Setup"}
                    </Text>
                  )}
                </Pressable>
              ))}
            </View>
          </View>
        );
      })}
      {!rows.length && <Text style={s.muted}>No matching connectors.</Text>}
      {selected && (
        <Sheet
          title={
            selected === "google"
              ? "Google connections"
              : selected === "mail"
                ? "HyperCode Mail"
                : selected === "awareness"
                  ? "Awareness"
                  : selected === "mdhub"
                    ? "MDHUB"
                    : selected === "github"
                      ? "GitHub"
                      : "OpenBot"
          }
          subtitle={
            selected === "google"
              ? w.mode === "sample"
                ? `${google?.account ?? "not connected"} · demo account, not a real Google sign-in`
                : google?.account
              : selected === "mail"
                ? mailbox?.account
                : selected === "awareness"
                  ? "Shared AI Database memory & remote triggers"
                  : selected === "mdhub"
                    ? "Documents, Agent Mail, tasks & handoffs"
                    : selected === "github"
                      ? "Default home for code & repositories"
                      : "A computer for your agent"
          }
          onClose={() => setSelected(undefined)}
        >
          {selected === "mail" ? (
            <MailboxSheet onClose={() => setSelected(undefined)} />
          ) : selected === "awareness" ? (
            <AwarenessSheet onClose={() => setSelected(undefined)} />
          ) : selected === "mdhub" ? (
            <MdhubSheet onClose={() => setSelected(undefined)} />
          ) : selected === "github" ? (
            <GithubSheet onClose={() => setSelected(undefined)} />
          ) : selected === "google" ? (
            <View style={{ gap: 18 }}>
              <Text style={s.muted}>
                {w.mode === "sample"
                  ? "This workspace ships with a fictional mailbox and calendar so the flows can be tried offline. Nothing here talks to Google — set WORKSPACE_MODE=live with a Google OAuth client to connect a real account."
                  : "Bring Gmail and Google Calendar into your conversations. Choose read access, then enable sending and editing when you need it."}
              </Text>
              <View style={[s.row, { gap: 7, flexWrap: "wrap" }]}>
                {google?.capabilities.map((cap) => (
                  <Chip key={cap}>{capabilityLabel(cap)}</Chip>
                ))}
              </View>
              <ErrorNotice error={error} />
              <Button busy={busy} primary icon={Link2} onPress={() => void connect("read")}>
                {w.mode === "sample"
                  ? "Load demo mailbox & calendar (no Google sign-in)"
                  : "Connect Google"}
              </Button>
              <Button busy={busy} onPress={() => void connect("write")}>
                Enable sending & editing
              </Button>
              {connected && (
                <Button busy={busy} danger onPress={() => void disconnect()}>
                  Disconnect Google
                </Button>
              )}
              <SettingsLine
                label="Environment"
                value={
                  w.mode === "sample" ? "Local · fictional demo data" : "Live workspace · real data"
                }
              />
              <SettingsLine
                label="Assistant"
                value={
                  w.runtime.provider === "sample"
                    ? "Guided workflows"
                    : w.runtime.provider === "agui"
                      ? w.runtime.configured
                        ? "External agent (AG-UI) connected"
                        : "External agent not reachable"
                      : w.runtime.configured
                        ? "Model connected"
                        : "Model not configured"
                }
              />
              <SettingsLine
                label="Rich Threads"
                value={w.runtime.richThreads ? "HyperCode Intelligence" : "Not connected"}
              />
              {w.degraded && w.degraded.length > 0 && (
                <SettingsLine
                  label="Google reads"
                  value={`Cached · ${w.degraded.map((d) => d.source).join(", ")} · ${w.degraded[0].message}`}
                />
              )}
              <Button
                small
                icon={ArrowDownToLine}
                onPress={() => void refresh().catch((e) => setError(String(e)))}
              >
                Refresh connections
              </Button>
            </View>
          ) : (
            <View style={{ gap: 14 }}>
              <Text style={s.text}>
                The OpenBot adapter is available in this open-source project. A live OpenBot backend
                has not been configured.
              </Text>
              <Text style={s.muted}>
                Your current computer uses HyperCode’s persistent Chromium worker. OpenBot
                integration will expand the execution backend while keeping this interface.
              </Text>
            </View>
          )}
        </Sheet>
      )}
    </View>
  );
}
function SettingsLine({ label, value }: { label: string; value: string }) {
  return (
    <View
      style={[
        s.between,
        { gap: 15, paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: colors.line },
      ]}
    >
      <Text style={s.muted}>{label}</Text>
      <Text style={[s.text, { fontSize: 12, flexShrink: 1, textAlign: "right" }]}>{value}</Text>
    </View>
  );
}

function capabilityLabel(value: string) {
  const scope = value.split("/").at(-1) || value;
  const names: Record<string, string> = {
    "gmail.readonly": "Read Gmail",
    "gmail.send": "Send Gmail",
    "calendar.events.readonly": "Read calendar events",
    "calendar.calendarlist.readonly": "Read calendar list",
    "calendar.events": "Manage calendar events",
    "calendar.readonly": "Read calendars",
  };
  return names[scope] || scope;
}
