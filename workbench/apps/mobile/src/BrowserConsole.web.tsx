import { Text, View } from "react-native";
import type { BrowserSession } from "../../../packages/domain/src";
import { colors, s } from "./ui";

export default function BrowserConsole({ browser }: { browser: BrowserSession }) {
  if (!browser.consoleUrl)
    return (
      <View style={{ padding: 24, gap: 8 }}>
        <Text style={s.heading}>Browser preview is not ready</Text>
        <Text style={s.muted}>Reconnect the browser session and try again.</Text>
      </View>
    );
  return (
    <iframe
      title="Remote browser session console"
      src={browser.consoleUrl}
      style={{
        height: 540,
        width: "100%",
        border: 0,
        borderRadius: 12,
        background: colors.canvas,
      }}
    />
  );
}
