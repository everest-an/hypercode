import Check from "lucide-react-native/dist/esm/icons/check.js";
import { Pressable, Text, View } from "react-native";
import { t, type LanguagePreference } from "./i18n";
import { type ColorModePreference, usePreferences } from "./preferences";
import { ACCENT_OPTIONS, Card, colors, s } from "./ui";

function Option({
  label,
  selected,
  onPress,
  swatch,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
  swatch?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 18,
        borderWidth: 1,
        borderColor: selected ? colors.blueDark : colors.line,
        backgroundColor: selected ? colors.blue : colors.subtle,
      }}
    >
      {swatch ? (
        <View
          style={{
            width: 13,
            height: 13,
            borderRadius: 7,
            backgroundColor: swatch,
            borderWidth: 1,
            borderColor: colors.line,
          }}
        />
      ) : null}
      <Text style={[s.small, { color: selected ? colors.blueDark : colors.text, fontWeight: "600" }]}>
        {label}
      </Text>
      {selected && !swatch ? <Check size={12} color={colors.blueDark} /> : null}
    </Pressable>
  );
}

export function PreferencesPanel() {
  const { preferences, setLanguage, setColorMode, setAccent } = usePreferences();
  const languageOptions: Array<{ id: LanguagePreference; label: string }> = [
    { id: "system", label: t("System") },
    { id: "zh", label: "简体中文" },
    { id: "en", label: "English" },
  ];
  const colorOptions: Array<{ id: ColorModePreference; label: string }> = [
    { id: "system", label: t("System") },
    { id: "dark", label: t("Dark") },
    { id: "light", label: t("Light") },
  ];
  return (
    <Card style={{ gap: 16 }}>
      <View style={{ gap: 8 }}>
        <Text style={s.heading}>{t("Language")}</Text>
        <Text style={s.small}>{t("Choose the interface language")}</Text>
        <View style={[s.row, { flexWrap: "wrap", gap: 8, marginTop: 2 }]}>
          {languageOptions.map((option) => (
            <Option
              key={option.id}
              label={option.label}
              selected={preferences.language === option.id}
              onPress={() => setLanguage(option.id)}
            />
          ))}
        </View>
      </View>
      <View style={{ gap: 8 }}>
        <Text style={s.heading}>{t("Color mode")}</Text>
        <Text style={s.small}>{t("Choose dark, light, or match your system")}</Text>
        <View style={[s.row, { flexWrap: "wrap", gap: 8, marginTop: 2 }]}>
          {colorOptions.map((option) => (
            <Option
              key={option.id}
              label={option.label}
              selected={preferences.colorMode === option.id}
              onPress={() => setColorMode(option.id)}
            />
          ))}
        </View>
      </View>
      <View style={{ gap: 8 }}>
        <Text style={s.heading}>{t("Accent color")}</Text>
        <Text style={s.small}>{t("Pick an accent color")}</Text>
        <View style={[s.row, { flexWrap: "wrap", gap: 8, marginTop: 2 }]}>
          {ACCENT_OPTIONS.map((option) => (
            <Option
              key={option.id}
              label={t(option.label)}
              swatch={option.swatch}
              selected={preferences.accent === option.id}
              onPress={() => setAccent(option.id)}
            />
          ))}
        </View>
      </View>
    </Card>
  );
}
