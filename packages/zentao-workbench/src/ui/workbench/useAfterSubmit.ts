import { useEffect, useRef } from "react";

/**
 * Runs `onSuccess` once a submit round-trip (submitting true -> false) ends
 * without an error, so forms can close or reset only after ZenTao accepted
 * the write and keep their input when it failed.
 */
export function useAfterSubmit(
  submitting: boolean,
  error: string | undefined,
  onSuccess: () => void,
): void {
  const wasSubmitting = useRef(false);
  const callback = useRef(onSuccess);
  callback.current = onSuccess;
  useEffect(() => {
    if (submitting) {
      wasSubmitting.current = true;
      return;
    }
    if (!wasSubmitting.current) return;
    wasSubmitting.current = false;
    if (!error) callback.current();
  }, [submitting, error]);
}
