import type { ReactNode } from "react";

/** A search result on one line: the file's name, then its path, which gives way first. */
export function InlineFileTitle(props: { readonly name: ReactNode; readonly path: ReactNode }) {
  return (
    <>
      {props.name}
      <span className="ms-2 text-muted-foreground/70 text-xs">{props.path}</span>
    </>
  );
}
