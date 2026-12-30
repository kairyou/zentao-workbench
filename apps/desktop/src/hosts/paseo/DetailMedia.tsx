import { useRpc } from "@getpaseo/plugin/client";
import type { DescriptionBlock, WorkItemImageView } from "@zentao-workbench/protocol";
import { Fragment, useEffect, useState } from "react";
import { ActivityIndicator, Image, Modal, StyleSheet, Text, View } from "react-native";
import { readPanelImageDataUri } from "../../panel/image-transfer";
import { Action, useStyles } from "./controls";
import { panelRpc } from "./rpc";

export function DetailBlocks({
  blocks,
  text,
  onImage,
}: {
  blocks?: DescriptionBlock[];
  text: string;
  onImage(image: WorkItemImageView): void;
}) {
  const s = useStyles();
  if (!blocks?.length)
    return (
      <Text selectable style={s.text}>
        {text}
      </Text>
    );
  return blocks.map((block, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: Normalized blocks are ordered text and image positions with no local state.
    <Fragment key={index}>
      {block.type === "image" && block.image ? (
        <ImageLink image={block.image} onImage={onImage} />
      ) : block.content ? (
        <Text selectable style={s.text}>
          {block.content}
        </Text>
      ) : null}
    </Fragment>
  ));
}

export function ImageLink({
  image,
  onImage,
}: {
  image: WorkItemImageView;
  onImage(image: WorkItemImageView): void;
}) {
  if (!image.imageId) return null;
  return (
    <Action
      label={image.alt ? `查看图片: ${image.alt}` : "查看图片"}
      onPress={() => onImage(image)}
    />
  );
}

export function DetailImagePreview({
  image,
  onClose,
}: {
  image: WorkItemImageView;
  onClose(): void;
}) {
  const s = useStyles();
  const [attempt, setAttempt] = useState(0);
  if (!image.imageId) return null;
  const label = image.alt || "图片预览";
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <View accessibilityViewIsModal style={[s.root, preview.frame]}>
        <View style={s.row}>
          <Text accessibilityRole="header" numberOfLines={1} style={[s.heading, preview.title]}>
            {label}
          </Text>
          <Action label="关闭" onPress={onClose} />
        </View>
        <PreviewImage
          key={attempt}
          imageId={image.imageId}
          label={label}
          retry={() => setAttempt(attempt + 1)}
        />
      </View>
    </Modal>
  );
}

function PreviewImage({
  imageId,
  label,
  retry,
}: {
  imageId: string;
  label: string;
  retry(): void;
}) {
  const s = useStyles();
  const request = useRpc(panelRpc);
  const [uri, setUri] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void readPanelImageDataUri(request, imageId, controller.signal).then(
      (source) => {
        if (!controller.signal.aborted) setUri(source);
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [imageId, request]);
  return (
    <View style={preview.body}>
      {failed ? (
        <>
          <Text accessibilityRole="alert" style={s.error}>
            图片加载失败
          </Text>
          <Action label="重试" onPress={retry} />
        </>
      ) : uri ? (
        <Image
          accessible
          accessibilityLabel={label}
          source={{ uri }}
          resizeMode="contain"
          style={preview.image}
          onError={() => setFailed(true)}
        />
      ) : (
        <ActivityIndicator accessibilityLabel="正在加载图片" color={s.text.color} />
      )}
    </View>
  );
}

const preview = StyleSheet.create({
  frame: { padding: 14, gap: 10 },
  title: { flex: 1, minWidth: 0 },
  body: { flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", gap: 8 },
  image: { width: "100%", height: "100%" },
});
