import { UploadShell } from "@/components/envelopes/upload-shell";

export default function NewEnvelopePage() {
  // The PDF goes through the app, which checks it before it is stored.
  return <UploadShell />;
}
