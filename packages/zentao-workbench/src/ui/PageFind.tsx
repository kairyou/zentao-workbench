import { type ReactNode, useRef } from "react";
import { ChevronDownIcon, ChevronUpIcon, CloseIcon } from "tdesign-icons-react";
import { Button, Input } from "tdesign-react";
import { useBrowserPageFind } from "../browser-page-find";

export function PageFind({ children, scope }: { children: ReactNode; scope?: HTMLElement }) {
  const content = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLElement>(null);
  const find = useBrowserPageFind({ content, toolbar, scope });

  return (
    <div className="page-find-shell">
      {find.open ? (
        <section ref={toolbar} className="page-find" aria-label="页内查找">
          {/* biome-ignore lint/a11y/noLabelWithoutControl: TDesign Input renders a native input inside this label. */}
          <label className="page-find-input">
            <span className="visually-hidden">查找当前页面</span>
            <Input
              size="small"
              placeholder="查找当前页面"
              value={find.query}
              onChange={find.setQuery}
              clearable
            />
          </label>
          <span className="page-find-count" role="status" aria-live="polite">
            {find.status}
          </span>
          <Button
            tag="button"
            size="small"
            variant="text"
            aria-label="上一个匹配"
            title="上一个匹配 (Shift+Enter)"
            disabled={!find.hasMatches}
            icon={<ChevronUpIcon />}
            onClick={() => find.move(-1)}
          />
          <Button
            tag="button"
            size="small"
            variant="text"
            aria-label="下一个匹配"
            title="下一个匹配 (Enter)"
            disabled={!find.hasMatches}
            icon={<ChevronDownIcon />}
            onClick={() => find.move(1)}
          />
          <Button
            tag="button"
            size="small"
            variant="text"
            aria-label="关闭查找"
            title="关闭查找 (Esc)"
            icon={<CloseIcon />}
            onClick={find.close}
          />
        </section>
      ) : null}
      <div ref={content} tabIndex={-1} className="page-find-content">
        {children}
      </div>
    </div>
  );
}
