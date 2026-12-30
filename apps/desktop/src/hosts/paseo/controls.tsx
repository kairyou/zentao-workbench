import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { createContext, type ReactNode, type Ref, useContext, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  type TextInputProps,
  View,
} from "react-native";

type Theme = PluginWorkspacePanelProps["theme"];
const StyleContext = createContext<ReturnType<typeof makeStyles> | undefined>(undefined);

export function PanelTheme({
  theme,
  compact,
  children,
}: {
  theme: Theme;
  compact: boolean;
  children: ReactNode;
}) {
  const styles = useMemo(() => makeStyles(theme.colors, compact), [theme.colors, compact]);
  return <StyleContext.Provider value={styles}>{children}</StyleContext.Provider>;
}

export function useStyles() {
  const styles = useContext(StyleContext);
  if (!styles) throw new Error("Missing Paseo workbench theme");
  return styles;
}

export function Action({
  label,
  accessibilityLabel,
  onPress,
  disabled,
  selected,
  loading,
}: {
  label: string;
  accessibilityLabel?: string;
  onPress(): void;
  disabled?: boolean;
  selected?: boolean;
  loading?: boolean;
}) {
  const s = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled, selected, busy: loading }}
      disabled={disabled}
      onPress={onPress}
      style={[s.button, selected && s.selected, disabled && s.disabled]}
    >
      <Text style={selected ? s.selectedLabel : s.text}>{label}</Text>
      {loading && (
        <ActivityIndicator size="small" color={selected ? s.selectedLabel.color : s.text.color} />
      )}
    </Pressable>
  );
}

export function Field({
  label,
  inputRef,
  ...props
}: TextInputProps & { label: string; inputRef?: Ref<TextInput> }) {
  const s = useStyles();
  return (
    <View style={s.field}>
      <Text style={s.muted}>{label}</Text>
      <TextInput
        ref={inputRef}
        accessibilityLabel={label}
        style={[s.input, props.multiline && s.multiline]}
        placeholderTextColor={s.muted.color}
        {...props}
      />
    </View>
  );
}

export type Option<T> = { value: T; label: string };

interface ChoiceProps<T> {
  label: string;
  options: Option<T>[];
  values: T[];
  onChange(values: T[]): void;
  multiple?: boolean;
  disabled?: boolean;
  empty?: string;
}

export function ChoiceField<T extends string | number>({
  disabled,
  empty = "请选择",
  ...props
}: ChoiceProps<T>) {
  const { label, options, values } = props;
  const s = useStyles();
  const [open, setOpen] = useState(false);
  const names = options.filter((option) => values.includes(option.value)).map(({ label }) => label);

  return (
    <View style={s.field}>
      <Text style={s.muted}>{label}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled, expanded: open }}
        disabled={disabled}
        style={[s.input, disabled && s.disabled]}
        onPress={() => setOpen(true)}
      >
        <Text style={s.text} numberOfLines={1}>
          {names.length > 1 ? `${names[0]} +${names.length - 1}` : (names[0] ?? empty)}
        </Text>
      </Pressable>
      {open && <ChoiceDialog {...props} disabled={disabled} onClose={() => setOpen(false)} />}
    </View>
  );
}

export function ChoiceDialog<T extends string | number>({
  label,
  options,
  values,
  onChange,
  multiple,
  onClose,
  disabled,
}: ChoiceProps<T> & { onClose(): void }) {
  const s = useStyles();
  const [draft, setDraft] = useState(values);
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const visible = query
    ? options.filter(({ label }) => label.toLowerCase().includes(query))
    : options;
  const accept = (next: T[]) => {
    onClose();
    onChange(next);
  };
  const choose = (value: T) => {
    if (!multiple) accept([value]);
    else
      setDraft((current) =>
        current.includes(value) ? current.filter((item) => item !== value) : [...current, value],
      );
  };
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <View style={s.backdrop}>
        <View accessibilityViewIsModal style={[s.dialog, s.choiceDialog]}>
          <Text style={s.heading}>{label}</Text>
          {options.length > 8 && <Field label="搜索选项" value={search} onChangeText={setSearch} />}
          <FlatList
            data={visible}
            style={s.choiceList}
            keyExtractor={(item) => String(item.value)}
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={<Text style={s.muted}>没有匹配选项</Text>}
            renderItem={({ item }) => (
              <Pressable
                accessibilityRole={multiple ? "checkbox" : "radio"}
                accessibilityState={{ checked: draft.includes(item.value), disabled }}
                disabled={disabled}
                onPress={() => choose(item.value)}
                style={[s.option, draft.includes(item.value) && s.selected]}
              >
                <Text style={draft.includes(item.value) ? s.selectedLabel : s.text}>
                  {item.label}
                </Text>
              </Pressable>
            )}
          />
          <View style={s.row}>
            <Action label="取消" onPress={onClose} />
            {multiple && (
              <>
                <Action label="清空" onPress={() => setDraft([])} />
                <Action label="确定" selected disabled={disabled} onPress={() => accept(draft)} />
              </>
            )}
          </View>
        </View>
      </View>
    </Modal>
  );
}

function makeStyles(colors: Theme["colors"], compact: boolean) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.surface0 },
    contents: { gap: compact ? 8 : 10, padding: compact ? 10 : 14 },
    section: { gap: 8, paddingVertical: 4 },
    card: {
      gap: 10,
      padding: compact ? 12 : 14,
      borderRadius: 10,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
    },
    metaCard: {
      gap: 6,
      padding: compact ? 10 : 12,
      borderRadius: 8,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
    },
    metaRow: {
      flexDirection: "row",
      alignItems: "baseline",
      justifyContent: "space-between",
      gap: 10,
    },
    metaLabel: { color: colors.foregroundMuted, fontSize: 12 },
    metaValue: { color: colors.foreground, fontSize: 12, fontWeight: "500", flexShrink: 1 },
    row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
    field: { gap: 4 },
    heading: { color: colors.foreground, fontWeight: "600", fontSize: 15 },
    sectionHeading: { color: colors.foregroundMuted, fontWeight: "600", fontSize: 12 },
    groupHeading: {
      color: colors.foregroundMuted,
      fontWeight: "600",
      fontSize: 12,
      paddingTop: 6,
      paddingBottom: 4,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    text: { color: colors.foreground, fontSize: 13 },
    cardTitle: { color: colors.foreground, fontSize: 13, fontWeight: "500", flexShrink: 1 },
    idText: { color: colors.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"] },
    muted: { color: colors.foregroundMuted, fontSize: 12 },
    error: { color: colors.statusDanger, fontSize: 12 },
    feedback: {
      gap: 6,
      padding: 12,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
      borderLeftWidth: 3,
      borderLeftColor: colors.accent,
      backgroundColor: colors.surface1,
    },
    input: {
      minWidth: 0,
      color: colors.foreground,
      backgroundColor: colors.surface0,
      borderColor: colors.border,
      borderRadius: 7,
      borderWidth: 1,
      paddingHorizontal: 9,
      paddingVertical: 7,
      fontSize: 13,
    },
    multiline: { minHeight: 76, textAlignVertical: "top" },
    findBar: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 6,
      paddingVertical: 5,
      backgroundColor: colors.surface1,
      borderBottomColor: colors.border,
      borderBottomWidth: 1,
    },
    findInput: { flex: 1, paddingVertical: 5, fontSize: 12 },
    button: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      backgroundColor: colors.surface2,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      paddingHorizontal: 9,
      paddingVertical: 6,
    },
    selected: { backgroundColor: colors.accent, borderColor: colors.accent },
    selectedLabel: { color: colors.accentForeground, fontSize: 13, fontWeight: "500" },
    disabled: { opacity: 0.5 },
    item: {
      gap: 5,
      paddingHorizontal: 11,
      paddingVertical: 9,
      borderRadius: 8,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      borderLeftWidth: 3,
      borderLeftColor: colors.border,
    },
    itemOverdue: { borderLeftColor: colors.statusDanger },
    itemWarning: { borderLeftColor: colors.statusWarning },
    itemActive: { borderLeftColor: colors.accent },
    itemDone: { borderLeftColor: colors.statusSuccess },
    itemHeader: { flexDirection: "row", alignItems: "flex-start", gap: 6 },
    badge: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 4,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface2,
    },
    badgeText: { color: colors.foreground, fontSize: 11, fontWeight: "500" },
    badgeDanger: { borderColor: colors.statusDanger },
    badgeDangerText: { color: colors.statusDanger },
    badgeWarning: { borderColor: colors.statusWarning },
    badgeWarningText: { color: colors.statusWarning },
    badgeInfo: { borderColor: colors.accent },
    badgeInfoText: { color: colors.accent },
    badgeSuccess: { borderColor: colors.statusSuccess },
    badgeSuccessText: { color: colors.statusSuccess },
    commentCard: {
      gap: 4,
      padding: 10,
      borderRadius: 8,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
    },
    backdrop: { flex: 1, justifyContent: "center", padding: 12, backgroundColor: colors.surface0 },
    dialog: {
      alignSelf: "center",
      width: "100%",
      maxWidth: 460,
      gap: 10,
      padding: 14,
      borderRadius: 12,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
    },
    choiceDialog: { height: "70%", maxHeight: 540 },
    choiceList: { flex: 1 },
    option: { borderRadius: 7, padding: 9 },
  });
}
