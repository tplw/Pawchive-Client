import { Check, ListMusic } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { IconButton } from "../../../shared/ui";

export function AddToQueueButton({ onQueue }: { onQueue: () => boolean }) {
  const [queued, setQueued] = useState(false);
  const reset = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(reset.current), []);

  return (
    <IconButton
      label={queued ? "Queued" : "Add to queue"}
      icon={queued ? Check : ListMusic}
      size="sm"
      active={queued}
      iconClassName={queued ? "queue-confirmation text-accent" : undefined}
      onClick={() => {
        if (!onQueue()) return;
        setQueued(true);
        window.clearTimeout(reset.current);
        reset.current = window.setTimeout(() => setQueued(false), 1200);
      }}
    />
  );
}
