import type { ComponentPropsWithoutRef } from "react";
import { useInView } from "../../../shared/lib/useInView";
import { needsArchiveRefresh } from "../../media/model/providers";
import { useArchivePreview } from "../../media/model/useArchivePreview";

type CoverProps = ComponentPropsWithoutRef<"img"> & { src: string };

function SavedCover({ src, ...props }: CoverProps) {
  const { ref, inView } = useInView<HTMLImageElement>();
  const url = useArchivePreview(src, inView);
  return <img ref={ref} src={url} {...props} />;
}

export function PlaylistCover(props: CoverProps) {
  return needsArchiveRefresh(props.src) ? <SavedCover key={props.src} {...props} /> : <img {...props} />;
}
