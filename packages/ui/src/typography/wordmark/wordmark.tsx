import type { ComponentProps } from "solid-js"
import { Logo } from "../../components/logo"

/** HyperCode wordmark, kept under the historical export name for existing callers. */
export function Wordmark(
  props: Pick<ComponentProps<"svg">, "class"> & { fade?: boolean; muted?: boolean; outline?: boolean },
) {
  return <Logo class={props.class} />
}
