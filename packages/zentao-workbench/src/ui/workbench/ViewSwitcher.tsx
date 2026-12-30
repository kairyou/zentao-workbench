import { Radio } from "tdesign-react";
import { useWorkbenchBridge } from "./bridge";

export function ViewSwitcher({ mode }: { mode: "personal" | "project" }): React.JSX.Element {
  const { postMessage } = useWorkbenchBridge();
  return (
    <div className="view-switcher" role="radiogroup" aria-label="浏览视角">
      <Radio.Group
        className="workbench-segments"
        variant="default-filled"
        theme="button"
        size="small"
        value={mode}
        options={[
          { label: "个人", value: "personal" },
          { label: "项目", value: "project" },
        ]}
        onChange={(value) => {
          if (value === "personal" || value === "project")
            postMessage({ type: "workbench/select-view", mode: value });
        }}
      />
    </div>
  );
}
