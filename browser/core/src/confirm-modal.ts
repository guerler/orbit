/** Orbit's confirmation modal, reduced to the yes/no the destructive gate needs. */

export interface ConfirmDeps {
  container: HTMLElement;
  /** Answer the agent, resuming the parked turn. */
  respond: (confirmId: string, approved: boolean) => void;
  /** Say in chat what was decided. */
  note: (text: string) => void;
  /** Takes down whatever is on screen once the page is disposed. */
  signal?: AbortSignal;
}

/** The id of a question the page asks for itself; the agent's ids are numbers. */
const PAGE = "page";

/**
 * Bind the modal: `show` asks for the agent, `dismiss` takes down a confirmation the agent
 * withdrew, and `ask` puts the page's own question and resolves with the answer.
 */
export function createConfirm(deps: ConfirmDeps) {
  const { container } = deps;
  const overlay = container.querySelector<HTMLElement>("#ext-overlay")!;
  const title = container.querySelector<HTMLElement>("#ext-title")!;
  const message = container.querySelector<HTMLElement>("#ext-message")!;
  const detail = container.querySelector<HTMLElement>("#ext-detail")!;
  const accept = container.querySelector<HTMLButtonElement>("#ext-accept")!;
  const deny = container.querySelector<HTMLButtonElement>("#ext-deny")!;

  /** The confirmation on screen, and how to take it down without answering it. */
  let shown: { id: string; close: () => void } | undefined;
  deps.signal?.addEventListener("abort", () => shown?.close());

  // One at a time, listeners torn down on answer, Escape reads as no.
  function open(
    id: string,
    request: any,
    answer: (approved: boolean) => void,
    withdrawn = () => {},
  ) {
    title.textContent = request?.title || "Confirm";
    const text: string = request?.message || "";
    const multiline = text.includes("\n");
    message.textContent = multiline ? "" : text;
    detail.textContent = multiline ? text : "";
    message.classList.toggle("hidden", multiline);
    detail.classList.toggle("hidden", !multiline);
    accept.textContent = request?.accept || "Yes";
    deny.textContent = request?.deny || "No";
    overlay.classList.remove("hidden");

    const close = () => {
      overlay.classList.add("hidden");
      accept.removeEventListener("click", onYes);
      deny.removeEventListener("click", onNo);
      container.removeEventListener("keydown", onKey, true);
      if (shown?.id === id) shown = undefined;
    };
    const respond = (approved: boolean) => {
      close();
      answer(approved);
    };
    const onYes = () => respond(true);
    const onNo = () => respond(false);
    const onKey = (e: Event) => {
      if ((e as KeyboardEvent).key === "Escape") {
        // Stopped here so Escape answers the modal and not the Stop handler.
        e.preventDefault();
        e.stopPropagation();
        respond(false);
      }
    };
    accept.addEventListener("click", onYes);
    deny.addEventListener("click", onNo);
    container.addEventListener("keydown", onKey, true);
    deny.focus();
    shown = {
      id,
      close: () => {
        close();
        withdrawn();
      },
    };
  }

  function show(confirmId: string, request: any) {
    // The agent's turn waits on its answer, so it takes the modal from the page's own question.
    if (shown?.id === PAGE) shown.close();
    open(confirmId, request, (approved) => {
      deps.respond(confirmId, approved);
      const message: string = request?.message || "";
      deps.note(
        approved ? (message.includes("\n") ? "Approved." : `Approved: ${message}`) : "Declined.",
      );
    });
  }

  /** Take down `confirmId` if it is still on screen; a newer confirmation stays. */
  function dismiss(confirmId: string) {
    if (shown?.id === confirmId) shown.close();
  }

  /** The page's own question: no while anything else is on screen, or when taken down. */
  function ask(request: {
    title: string;
    message: string;
    accept?: string;
    deny?: string;
  }): Promise<boolean> {
    if (shown) return Promise.resolve(false);
    return new Promise((resolve) => open(PAGE, request, resolve, () => resolve(false)));
  }

  return { show, dismiss, ask };
}
