import type { CommentImageDraft } from "@zentao-workbench/protocol";
import { readScreenshots } from "@zentao-workbench/workbench/browser-screenshots";
import { useCallback, useEffect, useRef, useState } from "react";
import { Image, Platform, StyleSheet, Text, type TextInput, View } from "react-native";
import { listenForScreenshotPaste, pickScreenshotFiles } from "./client/web";
import { Action, useStyles } from "./controls";

type Screenshot = CommentImageDraft & { id: number };

export function useCommentImages(
  enabled: boolean,
  disabled: boolean,
  initial: CommentImageDraft[] = [],
) {
  const available = enabled && Platform.OS === "web";
  const inputRef = useRef<TextInput>(null);
  const closePicker = useRef<() => void>(undefined);
  const nextId = useRef(initial.length + 1);
  const readingFiles = useRef(false);
  const [drafts, setDrafts] = useState<Screenshot[]>(() =>
    initial.map((image, index) => ({ ...image, id: index + 1 })),
  );
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");

  const add = useCallback(async (files: File[]) => {
    if (readingFiles.current) return;
    readingFiles.current = true;
    setReading(true);
    setError("");
    try {
      const images = (await readScreenshots(files)).map((image) => ({
        ...image,
        id: nextId.current++,
      }));
      setDrafts((current) => [...current, ...images]);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "读取截图失败");
    } finally {
      readingFiles.current = false;
      setReading(false);
    }
  }, []);

  useEffect(() => {
    if (available && !disabled) return listenForScreenshotPaste(inputRef.current, add);
  }, [add, available, disabled]);

  useEffect(() => () => closePicker.current?.(), []);

  return {
    available,
    inputRef,
    drafts,
    reading,
    error,
    pick() {
      closePicker.current?.();
      closePicker.current = pickScreenshotFiles(add);
    },
    remove(id: number) {
      setDrafts((current) => current.filter((draft) => draft.id !== id));
    },
  };
}

export function CommentImages({
  images,
  disabled,
}: {
  images: ReturnType<typeof useCommentImages>;
  disabled: boolean;
}) {
  const s = useStyles();
  if (!images.available && !images.drafts.length) return null;

  return (
    <View style={s.field}>
      {images.available && (
        <View style={s.row}>
          <Action label="插入图片" disabled={disabled || images.reading} onPress={images.pick} />
          <Text style={s.muted}>{images.reading ? "正在读取图片" : "可直接在输入框粘贴截图"}</Text>
        </View>
      )}
      {images.drafts.length > 0 && (
        <View style={s.row}>
          {images.drafts.map(({ id, dataUrl }) => (
            <View key={id} style={s.field}>
              <Image
                accessibilityLabel={`截图 ${id}`}
                source={{ uri: dataUrl }}
                style={styles.thumbnail}
                resizeMode="contain"
              />
              <Action
                label={`移除截图 ${id}`}
                disabled={disabled}
                onPress={() => images.remove(id)}
              />
            </View>
          ))}
        </View>
      )}
      {!!images.error && (
        <Text accessibilityRole="alert" style={s.error}>
          {images.error}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  thumbnail: { width: 88, height: 64, borderRadius: 6 },
});
