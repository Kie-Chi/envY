import type { ReactNode } from "react";

export type Glyph =
  | "done"
  | "failed"
  | "working"
  | "waiting"
  | "draft"
  | "sync"
  | "file"
  | "image"
  | "diff"
  | "quote"
  | "open"
  | "add"
  | "dismiss"
  | "alerts"
  | "moon"
  | "chats"
  | "terminal"
  | "clock"
  | "tools"
  | "tokens"
  | "tests"
  | "commit"
  | "prev"
  | "next"
  | "more"
  | "less"
  | "read";
export type Status = "done" | "failed" | "working" | "waiting";
export type MetricProps = {
  icon: Glyph;
  label: string;
  value?: string;
  status?: Status | undefined;
};
export type ChangeProps = {
  expanded?: boolean;
  path?: string;
  count?: number;
  additions?: number | undefined;
  deletions?: number | undefined;
  onPress?: (() => void) | undefined;
};
export type OptionProps<V extends number | string> = {
  label: string;
  values: readonly V[];
  unit?: string;
  labels?: Record<V, string>;
  selected: V;
  onSelect: (value: V) => void;
};
export type MenuProps = {
  title: string;
  state?: string;
  status?: Status;
  time?: string | undefined;
  actions?: ReactNode;
  count?: number;
  alert?: string | null;
  open: boolean;
  onOpen: (open: boolean) => void;
  children: ReactNode;
};
export type CatchUpProps = {
  expanded: boolean;
  count: number;
  onToggle: () => void;
  footer: ReactNode;
  children: ReactNode;
};
export type ResultProps = {
  waiting: boolean;
  title: string;
  text?: string | undefined;
  onPress: () => void;
  onRead?: (() => void) | undefined;
};
export type ControlProps = {
  children: string;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
  expanded?: boolean;
  icon: Glyph;
  iconOnly?: boolean;
  status?: Status;
  detail?: string;
};
