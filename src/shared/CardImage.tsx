import type { ComponentProps } from "react";
import { useInView } from "./lib/useInView";

type Props = ComponentProps<"img"> & { src: string };

export function CardImage(props: Props) {
  return props.loading === "eager" ? <img {...props} /> : <DirectImage {...props} />;
}

function DirectImage({ ref: forwarded, ...props }: Props) {
  const { ref, inView } = useInView<HTMLImageElement>("0px", false);
  return <img {...props} fetchPriority={props.fetchPriority ?? (inView ? "high" : "auto")}
    ref={(node) => {
      ref.current = node;
      if (typeof forwarded === "function") forwarded(node);
      else if (forwarded) forwarded.current = node;
    }} />;
}
