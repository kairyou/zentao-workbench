import { type ReactNode, useContext } from "react";
import { Button } from "tdesign-react";
import { WorkbenchBridgeContext } from "./bridge";

export function ErrorBanner({
  children,
  onRetry,
  retryDisabled,
}: {
  children: ReactNode;
  onRetry?: () => void;
  retryDisabled?: boolean;
}): React.JSX.Element {
  const openLogs = useContext(WorkbenchBridgeContext)?.openLogs;
  return (
    <div className="error-banner">
      <div role="alert">{children}</div>
      {onRetry || openLogs ? (
        <div className="error-banner-actions">
          {openLogs ? (
            <Button size="small" variant="text" onClick={openLogs}>
              查看日志
            </Button>
          ) : null}
          {onRetry ? (
            <Button size="small" variant="outline" disabled={retryDisabled} onClick={onRetry}>
              重试
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
