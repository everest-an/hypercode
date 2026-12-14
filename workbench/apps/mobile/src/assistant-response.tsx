import { useCallback, useEffect, useState } from "react";
import {
  Image,
  Linking,
  Platform,
  Text,
  type TextStyle,
  useWindowDimensions,
} from "react-native";
import Markdown, { type MarkdownStyles, type RenderRules } from "react-native-markdown-renderer";
import { assistantMarkdown, isSafeAssistantUrl } from "./assistant-markdown";
import { colors, ErrorNotice } from "./ui";

const mono = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });
const textStyle = { color: colors.text, fontSize: 14, lineHeight: 21 };
const style: Partial<MarkdownStyles> = {
  text: textStyle,
  paragraph: { marginTop: 0, marginBottom: 5 },
  list: { marginBottom: 5 },
  headingContainer: { marginTop: 7, marginBottom: 3 },
  heading1: { fontSize: 19, lineHeight: 25 },
  heading2: { fontSize: 17, lineHeight: 23 },
  heading3: { fontSize: 15, lineHeight: 21 },
  link: { color: colors.blueDark, textDecorationLine: "underline" },
  codeInline: {
    backgroundColor: "#1A1D21",
    color: "#E6EDF3",
    fontFamily: mono,
    fontSize: 12,
    paddingHorizontal: 4,
    borderRadius: 4,
  },
  codeBlock: { backgroundColor: "#0B0D0F", color: "#E6EDF3", fontFamily: mono, fontSize: 12 },
};

function MarkdownImage({ src, alt }: { src: string; alt?: string }) {
  const { width } = useWindowDimensions();
  const [aspect, setAspect] = useState(1.6);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isSafeAssistantUrl(src)) {
      setFailed(true);
      return;
    }
    let alive = true;
    if (typeof Image.getSize !== "function") return;
    Image.getSize(
      src,
      (imageWidth, imageHeight) => {
        if (!alive || imageWidth <= 0 || imageHeight <= 0) return;
        setAspect(Math.min(2.2, Math.max(0.85, imageWidth / imageHeight)));
      },
      () => {
        if (alive) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [src]);

  if (failed || !isSafeAssistantUrl(src)) {
    return (
      <Text selectable style={{ color: colors.muted, fontSize: 12, lineHeight: 18 }}>
        {alt ? `[Image: ${alt}]` : "[Image]"}
      </Text>
    );
  }

  const compact = aspect <= 1.35;
  const imageWidth = compact ? Math.min(132, width - 72) : Math.min(width - 72, 520);
  return (
    <Text>
      <Image
        source={{ uri: src }}
        style={{
          width: imageWidth,
          aspectRatio: aspect,
          borderRadius: 14,
          backgroundColor: colors.card,
          marginVertical: 6,
        }}
        resizeMode="contain"
        accessible={!!alt}
        accessibilityLabel={alt}
        onError={() => setFailed(true)}
        onLoad={(event) => {
          const source = event.nativeEvent?.source;
          if (source?.width && source?.height) {
            setAspect(Math.min(2.2, Math.max(0.85, source.width / source.height)));
          }
        }}
      />
      {!!alt && (
        <Text style={{ color: colors.muted, fontSize: 10, lineHeight: 15 }}>{`\n${alt}`}</Text>
      )}
    </Text>
  );
}

const renderCodeBlock: RenderRules["fence"] = (node) => (
  <Text
    key={node.key}
    selectable
    style={{
      backgroundColor: "#0B0D0F",
      color: "#E6EDF3",
      fontFamily: mono,
      fontSize: 12,
      lineHeight: 18,
      borderRadius: 12,
      padding: 12,
      marginVertical: 8,
    }}
  >
    {node.content.replace(/\n$/, "")}
  </Text>
);

const rules: RenderRules = {
  textgroup: (node, children) => (
    <Text key={node.key} selectable style={textStyle}>
      {children}
    </Text>
  ),
  image: (node) => {
    const src = typeof node.attributes.src === "string" ? node.attributes.src : "";
    const alt = typeof node.attributes.alt === "string" ? node.attributes.alt : undefined;
    return <MarkdownImage key={node.key} src={src} alt={alt} />;
  },
  code_block: renderCodeBlock,
  fence: renderCodeBlock,
};

export function AssistantResponse({ content }: { content: string }) {
  const [linkError, setLinkError] = useState("");
  const onLinkPress = useCallback((url: string) => {
    if (!isSafeAssistantUrl(url)) return false;
    setLinkError("");
    void Linking.openURL(url).catch((error) =>
      setLinkError(error instanceof Error ? error.message : String(error)),
    );
    return false;
  }, []);
  return (
    <>
      <Markdown
        markdownit={assistantMarkdown}
        style={style}
        rules={rules}
        onLinkPress={onLinkPress}
      >
        {content}
      </Markdown>
      <ErrorNotice error={linkError} />
    </>
  );
}
