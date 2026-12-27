import type { LucideIcon } from "lucide-react-native";
import ArrowUpRight from "lucide-react-native/dist/esm/icons/arrow-up-right.js";
import Check from "lucide-react-native/dist/esm/icons/check.js";
import ChevronRight from "lucide-react-native/dist/esm/icons/chevron-right.js";
import X from "lucide-react-native/dist/esm/icons/x.js";
import { createContext, type ReactNode, useContext } from "react";
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  type TextInputProps,
  useWindowDimensions,
  View,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { localeTag, t } from "./i18n";

export type ThemeMode = "dark" | "light";
export type Accent = "sky" | "mint" | "violet" | "amber";

export type Palette = {
  canvas: string;
  card: string;
  text: string;
  muted: string;
  line: string;
  blue: string;
  blueDark: string;
  sky: string;
  green: string;
  lavender: string;
  orange: string;
  danger: string;
  subtle: string;
  selected: string;
  primary: string;
  onPrimary: string;
  success: string;
  textSecondary: string;
  handle: string;
  modalShade: string;
};

const ACCENT_VALUES: Record<
  Accent,
  {
    dark: { accent: string; surface: string; soft: string };
    light: { accent: string; surface: string; soft: string };
  }
> = {
  sky: {
    dark: { accent: "#63B3ED", surface: "#10222F", soft: "#0D161C" },
    light: { accent: "#1D4ED8", surface: "#DCEBFF", soft: "#EEF5FF" },
  },
  mint: {
    dark: { accent: "#58D3AE", surface: "#0F2A22", soft: "#0B1B16" },
    light: { accent: "#0F766E", surface: "#D7F5EA", soft: "#ECFDF5" },
  },
  violet: {
    dark: { accent: "#A78BFA", surface: "#1C1733", soft: "#141022" },
    light: { accent: "#6D28D9", surface: "#EAE4FF", soft: "#F5F3FF" },
  },
  amber: {
    dark: { accent: "#F6B45C", surface: "#2A1F10", soft: "#1E160C" },
    light: { accent: "#B45309", surface: "#FCEBD0", soft: "#FFF7ED" },
  },
};

export const ACCENT_OPTIONS: ReadonlyArray<{ id: Accent; label: string; swatch: string }> = [
  { id: "sky", label: "Sky", swatch: ACCENT_VALUES.sky.dark.accent },
  { id: "mint", label: "Mint", swatch: ACCENT_VALUES.mint.dark.accent },
  { id: "violet", label: "Violet", swatch: ACCENT_VALUES.violet.dark.accent },
  { id: "amber", label: "Amber", swatch: ACCENT_VALUES.amber.dark.accent },
];

function buildPalette(mode: ThemeMode, accent: Accent): Palette {
  const value = ACCENT_VALUES[accent][mode];
  const base =
    mode === "dark"
      ? {
          canvas: "#000000",
          card: "#0E0F11",
          text: "#F4F6F8",
          muted: "#8B939B",
          line: "#1E2024",
          subtle: "#16181C",
          selected: "#1D2025",
          green: "#10231A",
          lavender: "#171523",
          orange: "#241A10",
          danger: "#E5736B",
          success: "#54D18F",
          textSecondary: "#D7DBDF",
          handle: "#3F444A",
          modalShade: "rgba(35,48,44,0.25)",
        }
      : {
          canvas: "#F5F7FA",
          card: "#FFFFFF",
          text: "#0F172A",
          muted: "#64748B",
          line: "#E2E8F0",
          subtle: "#EEF2F6",
          selected: "#E2E8F0",
          green: "#E6F7EE",
          lavender: "#F1ECFF",
          orange: "#FFF4E5",
          danger: "#DC2626",
          success: "#16A34A",
          textSecondary: "#334155",
          handle: "#CBD5E1",
          modalShade: "rgba(15,23,42,0.28)",
        };
  return {
    ...base,
    blue: value.surface,
    blueDark: value.accent,
    sky: value.soft,
    primary: mode === "dark" ? value.surface : value.accent,
    onPrimary: mode === "dark" ? base.text : "#FFFFFF",
  };
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    row: { flexDirection: "row", alignItems: "center" },
    between: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
    text: { color: c.text, fontSize: 14, lineHeight: 21 },
    muted: { color: c.muted, fontSize: 13, lineHeight: 19 },
    small: { color: c.muted, fontSize: 10, lineHeight: 15 },
    label: {
      color: c.muted,
      fontSize: 9,
      fontWeight: "700",
      letterSpacing: 1.3,
      textTransform: "uppercase",
    },
    title: { color: c.text, fontSize: 21, fontWeight: "600", letterSpacing: -0.6 },
    heading: { color: c.text, fontSize: 15, fontWeight: "600", letterSpacing: -0.2 },
    card: {
      backgroundColor: c.card,
      borderRadius: 20,
      borderWidth: 0,
      borderColor: c.line,
      padding: 16,
    },
    divider: { height: 1, backgroundColor: c.line, marginVertical: 18 },
    input: {
      borderWidth: 1,
      borderColor: c.line,
      borderRadius: 18,
      paddingHorizontal: 14,
      paddingVertical: 10,
      color: c.text,
      fontSize: 15,
      backgroundColor: c.card,
      minHeight: 44,
    },
    field: { gap: 7, marginBottom: 16 },
    button: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
      paddingHorizontal: 17,
      minHeight: 42,
      paddingVertical: 10,
      borderRadius: 24,
    },
    primary: { backgroundColor: c.primary },
    secondary: { backgroundColor: c.subtle },
    buttonText: { fontSize: 13, fontWeight: "600" },
    chip: {
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 20,
      alignSelf: "flex-start",
      backgroundColor: c.subtle,
    },
    chipText: { fontSize: 10, fontWeight: "600", color: c.muted },
    iconBox: {
      width: 42,
      height: 42,
      borderRadius: 13,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: c.sky,
    },
    error: { padding: 12, borderRadius: 12, backgroundColor: "#2A1512", marginVertical: 8, gap: 4 },
    modalShade: {
      flex: 1,
      backgroundColor: c.modalShade,
      justifyContent: "center",
      alignItems: "center",
      padding: 20,
    },
    sheet: {
      backgroundColor: c.canvas,
      borderRadius: 26,
      width: "100%",
      maxWidth: 790,
      maxHeight: "94%",
      overflow: "hidden",
      borderWidth: 1,
      borderColor: c.line,
    },
  });

let activePalette = buildPalette("dark", "sky");
let activeStyles = createStyles(activePalette);

export function applyTheme(mode: ThemeMode, accent: Accent) {
  activePalette = buildPalette(mode, accent);
  activeStyles = createStyles(activePalette);
}

export const colors: Palette = new Proxy({} as Palette, {
  get: (_target, key) => activePalette[key as keyof Palette],
  ownKeys: () => Reflect.ownKeys(activePalette),
  getOwnPropertyDescriptor: (_target, key) => ({
    enumerable: true,
    configurable: true,
    value: activePalette[key as keyof Palette],
  }),
});

type Styles = ReturnType<typeof createStyles>;

export const s: Styles = new Proxy({} as Styles, {
  get: (_target, key) => activeStyles[key as keyof Styles],
  ownKeys: () => Reflect.ownKeys(activeStyles),
  getOwnPropertyDescriptor: (_target, key) => ({
    enumerable: true,
    configurable: true,
    value: activeStyles[key as keyof Styles],
  }),
});

export function Button({
  children,
  onPress,
  icon: Icon,
  primary,
  disabled,
  busy,
  small,
  danger,
  style,
}: {
  children: ReactNode;
  onPress: () => void;
  icon?: LucideIcon;
  primary?: boolean;
  disabled?: boolean;
  busy?: boolean;
  small?: boolean;
  danger?: boolean;
  style?: ViewStyle;
}) {
  const color = danger ? colors.danger : primary ? colors.onPrimary : colors.text;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled || busy}
      accessibilityState={{ disabled: !!(disabled || busy), busy: !!busy }}
      onPress={onPress}
      style={({ pressed }) => [
        s.button,
        primary ? s.primary : s.secondary,
        small && { minHeight: 38, paddingVertical: 7, paddingHorizontal: 13 },
        (disabled || busy) && { opacity: 0.5 },
        pressed && { transform: [{ scale: 0.98 }] },
        style,
      ]}
    >
      {busy ? (
        <ActivityIndicator color={color} size="small" />
      ) : Icon ? (
        <Icon size={15} color={color} />
      ) : null}
      <Text style={[s.buttonText, { color }]}>{children}</Text>
    </Pressable>
  );
}
export function IconButton({
  icon: Icon,
  label,
  onPress,
}: {
  icon: LucideIcon;
  label: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [
        {
          width: 44,
          height: 44,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 22,
          backgroundColor: pressed ? colors.selected : colors.card,
        },
      ]}
    >
      <Icon size={20} strokeWidth={1.8} color={colors.text} />
    </Pressable>
  );
}
export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  return <View style={[s.card, style]}>{children}</View>;
}
export function Chip({ children, tint }: { children: ReactNode; tint?: string }) {
  return (
    <View style={[s.chip, tint ? { backgroundColor: tint } : null]}>
      <Text style={s.chipText}>{children}</Text>
    </View>
  );
}
export function Field({ label, ...props }: TextInputProps & { label: string }) {
  return (
    <View style={s.field}>
      <Text style={[s.small, { fontWeight: "600", color: colors.text }]}>{label}</Text>
      <TextInput
        placeholderTextColor={colors.muted}
        accessibilityLabel={label}
        {...props}
        style={[
          s.input,
          props.multiline && { minHeight: 120, textAlignVertical: "top" },
          props.style,
        ]}
      />
    </View>
  );
}
export function Empty({
  icon: Icon,
  title,
  detail,
  children,
}: {
  icon: LucideIcon;
  title: string;
  detail: string;
  children?: ReactNode;
}) {
  return (
    <View style={{ alignItems: "center", padding: 40, gap: 13 }}>
      <View style={[s.iconBox, { width: 55, height: 55, borderRadius: 18 }]}>
        <Icon size={24} color={colors.blueDark} />
      </View>
      <Text style={s.heading}>{title}</Text>
      <Text style={[s.muted, { textAlign: "center", maxWidth: 360 }]}>{detail}</Text>
      {children}
    </View>
  );
}
export function ErrorNotice({ error }: { error?: string }) {
  return error ? (
    <View accessibilityRole="alert" style={s.error}>
      <Text style={[s.text, { color: colors.danger }]}>{error}</Text>
    </View>
  ) : null;
}
/**
 * On iPad split view, detail sheets render inline in the right pane so the
 * sidebar and list stay visible instead of covering the whole window.
 */
export const InlineSheetContext = createContext(false);
export function Sheet({
  title,
  subtitle,
  children,
  onClose,
  wide,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const inline = useContext(InlineSheetContext);
  const compact = width < 600;
  const header = (
    <View
      style={[
        s.between,
        {
          padding: inline ? 20 : compact ? 20 : 24,
          borderBottomWidth: 1,
          borderBottomColor: colors.line,
        },
      ]}
    >
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={s.title}>{title}</Text>
        {!!subtitle && <Text style={s.muted}>{subtitle}</Text>}
      </View>
      <IconButton icon={X} label={t("Close details")} onPress={onClose} />
    </View>
  );
  const body = (
    <ScrollView
      style={inline ? { flex: 1 } : undefined}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerStyle={{ padding: inline ? 20 : compact ? 20 : 24 }}
    >
      {children}
    </ScrollView>
  );
  if (inline)
    return (
      <View style={{ flex: 1, backgroundColor: colors.canvas }}>
        {header}
        {body}
      </View>
    );
  return (
    <Modal transparent animationType={compact ? "slide" : "fade"} visible onRequestClose={onClose}>
      <View style={[s.modalShade, compact && { padding: 0, justifyContent: "flex-end" }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Close details")}
          onPress={onClose}
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
        />
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          style={[
            s.sheet,
            wide && { maxWidth: 1050 },
            compact && {
              borderBottomLeftRadius: 0,
              borderBottomRightRadius: 0,
              paddingBottom: Math.max(insets.bottom, 12),
              maxHeight: "94%",
            },
          ]}
        >
          {compact && (
            <View
              style={{
                alignSelf: "center",
                width: 34,
                height: 4,
                borderRadius: 3,
                backgroundColor: colors.handle,
                marginTop: 10,
              }}
            />
          )}
          {header}
          {body}
        </View>
      </View>
    </Modal>
  );
}
export function CheckRow({
  label,
  checked,
  onPress,
}: {
  label: string;
  checked: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      onPress={onPress}
      style={[s.row, { gap: 10, paddingVertical: 9 }]}
    >
      <View
        style={{
          width: 19,
          height: 19,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: checked ? colors.primary : colors.line,
          backgroundColor: checked ? colors.primary : colors.subtle,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {checked && <Check size={13} color={colors.onPrimary} />}
      </View>
      <Text style={[s.text, { flex: 1 }]}>{label}</Text>
    </Pressable>
  );
}
export function SectionHeading({
  title,
  action,
  onPress,
}: {
  title: string;
  action?: string;
  onPress?: () => void;
}) {
  return (
    <View style={[s.between, { marginBottom: 19 }]}>
      <Text style={s.heading}>{title}</Text>
      {action && onPress && (
        <Pressable accessibilityRole="button" onPress={onPress} style={[s.row, { gap: 5 }]}>
          <Text style={[s.small, { color: colors.text }]}>{action}</Text>
          <ArrowUpRight size={13} color={colors.muted} />
        </Pressable>
      )}
    </View>
  );
}
export function LinkRow({
  title,
  detail,
  onPress,
  icon: Icon,
  tint,
}: {
  title: string;
  detail?: string;
  onPress: () => void;
  icon: LucideIcon;
  tint?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        s.row,
        { paddingVertical: 13, gap: 14, borderRadius: 10 },
        pressed && { backgroundColor: colors.canvas },
      ]}
    >
      <View style={[s.iconBox, { backgroundColor: tint || colors.sky }]}>
        <Icon size={19} color={colors.text} />
      </View>
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={[s.text, { fontWeight: "500" }]}>{title}</Text>
        {!!detail && <Text style={s.small}>{detail}</Text>}
      </View>
      <ChevronRight size={15} color={colors.muted} />
    </Pressable>
  );
}
/** HyperCode brand mark used across assistant surfaces. */
export function Mascot({
  size = 42,
  variant = "sky",
}: {
  size?: number;
  variant?: "sky" | "sand" | "lilac";
}) {
  const palette = {
    sky: colors.sky,
    sand: colors.orange,
    lilac: colors.lavender,
  }[variant];
  return (
    <View accessibilityLabel="HyperCode" style={{ width: size, height: size }}>
      <View
        style={{
          position: "absolute",
          top: size * 0.15,
          left: size * 0.12,
          width: size * 0.76,
          height: size * 0.76,
          borderRadius: size,
          backgroundColor: palette,
        }}
      />
      <Image
        source={require("../assets/icon.png")}
        resizeMode="contain"
        style={{ width: size, height: size }}
        accessible={false}
      />
    </View>
  );
}
export function dateLabel(value: string, options?: Intl.DateTimeFormatOptions) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString(localeTag(), options || { month: "short", day: "numeric" });
}
export function timeLabel(value: string, timeZone?: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleTimeString(localeTag(), { hour: "numeric", minute: "2-digit", timeZone });
}
export function relativeDate(value: string) {
  const diff = Date.now() - new Date(value).getTime();
  return diff < 60_000
    ? t("Just now")
    : diff < 3600_000
      ? t("{count}m ago", { count: Math.floor(diff / 60_000) })
      : diff < 86400_000
        ? t("{count}h ago", { count: Math.floor(diff / 3600_000) })
        : dateLabel(value);
}

export function resultSummary(value: string) {
  return /^Saved to (?:sample|local) sent mail(?: · .+)?$/.test(value)
    ? t("Reply saved in your local Sent mail.")
    : value;
}
