import { toast } from "sonner";

// Thin wrapper so call sites read like notify.success(...) and so we can
// adjust styling/duration in one place if the design changes.
export const notify = {
  success: (msg: string, opts?: { description?: string }) =>
    toast.success(msg, { description: opts?.description }),
  error: (msg: string, opts?: { description?: string }) =>
    toast.error(msg, { description: opts?.description }),
  info: (msg: string, opts?: { description?: string }) =>
    toast(msg, { description: opts?.description }),
  warning: (msg: string, opts?: { description?: string }) =>
    toast.warning(msg, { description: opts?.description }),
  promise<T>(p: Promise<T>, msgs: { loading: string; success: string; error: string }) {
    return toast.promise(p, msgs);
  },
};
