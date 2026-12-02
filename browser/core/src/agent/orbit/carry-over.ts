import type { ConversationId, Storage } from "@earendil-works/pi-durable";

import type { Brand } from "../brand";
import { Sessions } from "../documents";
import { context, Runtime, type Placement, type RuntimeConfig } from "../runtime";

export async function carryOver(
  from: Storage,
  to: Runtime,
  placement: Placement,
  config: RuntimeConfig,
  brand: Brand,
): Promise<boolean> {
  let carried = false;
  const historyId = placement.historyId;
  if (historyId && !(await to.kept(placement))) {
    const old = await Runtime.open({ storage: from, config, brand, extensions: [] });
    try {
      const known = (await old.harness.snapshot(Sessions, context))?.byHistory[historyId];
      const found =
        known === undefined
          ? undefined
          : await old.harness.conversation(known as ConversationId, context);
      if (found) {
        await to.open(await old.export(found), await old.savedAs(found));
        carried = true;
      }
    } finally {
      await old.close();
    }
  }
  return carried;
}
