import { useEffect, useState } from "react";
import { subscribeUpdateState, updateState, type UpdateState } from "../update-state.ts";

/** The shared update state (update-state.ts), re-read on every change. */
export function useUpdateState(): UpdateState {
  const [state, setState] = useState(updateState);
  useEffect(() => subscribeUpdateState(() => setState(updateState())), []);
  return state;
}
