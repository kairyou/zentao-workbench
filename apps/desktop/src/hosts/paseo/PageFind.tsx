import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import type { ReactNode } from "react";
import { Text, TextInput, View } from "react-native";
import { useWebPageFind } from "./client/web";
import { Action, useStyles } from "./controls";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];

export function PageFind({ children, colors }: { children: ReactNode; colors: Colors }) {
  const s = useStyles();
  const find = useWebPageFind(colors.accent, colors.accentForeground);
  if (!find.available) return children;

  return (
    <View ref={find.scope} style={s.root}>
      {find.open && (
        <View ref={find.toolbar} style={s.findBar} accessibilityLabel="页内查找">
          <TextInput
            accessibilityLabel="查找当前页面"
            placeholder="查找当前页面"
            placeholderTextColor={s.muted.color}
            style={[s.input, s.findInput]}
            value={find.query}
            onChangeText={find.setQuery}
          />
          <Text accessibilityLiveRegion="polite" style={s.muted}>
            {find.status}
          </Text>
          <Action
            label="↑"
            accessibilityLabel="上一个匹配"
            disabled={!find.hasMatches}
            onPress={() => find.move(-1)}
          />
          <Action
            label="↓"
            accessibilityLabel="下一个匹配"
            disabled={!find.hasMatches}
            onPress={() => find.move(1)}
          />
          <Action label="×" accessibilityLabel="关闭查找" onPress={find.close} />
        </View>
      )}
      <View ref={find.content} tabIndex={-1} style={s.root}>
        {children}
      </View>
    </View>
  );
}
