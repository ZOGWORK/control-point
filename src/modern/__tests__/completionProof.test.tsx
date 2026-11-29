// Proof of completion with Bruno's check: the task's proof setting sets the
// hint and what "Mark done" needs (nothing, for a task that needs no proof),
// a link counts as proof, phones get a camera button, and Bruno's follow-up
// question shows above the note while he's waiting on an answer.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const dialog = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('../../components/dialog', async (orig) => ({ ...(await orig<object>()), notify: dialog.notify }));

import { CompletionDialog } from '../pages/tasks/TaskDialogs';

afterEach(cleanup);
beforeEach(() => {
  // jsdom has no object URLs; the dialog previews each photo with one.
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:proof-${(n += 1)}`);
  URL.revokeObjectURL = vi.fn();
  dialog.notify.mockReset();
});

function show(task: any, props: Partial<Parameters<typeof CompletionDialog>[0]> = {}) {
  return render(
    <CompletionDialog task={{ id: 1, title: 'Wire the hub', ...task }} notes="" onNotesChange={() => {}} link="" onLinkChange={() => {}}
      files={[]} onFilesChange={vi.fn()} completing={false} onSubmit={() => {}} onClose={() => {}} {...props} />,
  );
}
const markDone = () => screen.getByRole('button', { name: /Mark done|Send answer|Bruno is checking/ });

describe('completion proof', () => {
  it('a task that needs no proof can be marked done empty', () => {
    show({ proof_requirement: 'none' });
    expect(screen.getByText(/No proof needed/)).toBeTruthy();
    expect((markDone() as HTMLButtonElement).disabled).toBe(false);
  });

  it('other tasks need a note, a photo or a link', () => {
    show({ proof_requirement: 'auto' });
    expect((markDone() as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    show({ proof_requirement: 'link' }, { link: 'https://github.com/team/robot' });
    expect(screen.getByText(/Link to the work/)).toBeTruthy();
    expect((markDone() as HTMLButtonElement).disabled).toBe(false);
  });

  it('has a camera button that opens the back camera on phones', () => {
    show({});
    expect(screen.getByText('Camera')).toBeTruthy();
    expect(document.body.querySelector('input[capture="environment"]')).toBeTruthy();
  });

  it("shows Bruno's question and waits for the answer", () => {
    show({}, { notes: 'Tuned it', aiQuestion: 'Which values did you change?' });
    expect(screen.getByRole('alert').textContent).toMatch(/Which values did you change\?/);
    expect(markDone().textContent).toMatch(/Send answer/);
  });

  it('says Bruno is checking while he reads it', () => {
    show({}, { notes: 'Tuned the PID', verifying: true });
    expect(markDone().textContent).toMatch(/Bruno is checking/);
    expect((markDone() as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('offers an override that skips Bruno and sends the finish to a manager', () => {
    const onOverride = vi.fn();
    show({}, { notes: 'Invoice attached', aiQuestion: 'Which order sheet is this?', onOverride });
    const button = screen.getByRole('button', { name: /Send to a manager instead/ });
    expect(button).toBeTruthy();
    fireEvent.click(button);
    expect(onOverride).toHaveBeenCalledTimes(1);
  });

  it('shows the override even before Bruno asks anything', () => {
    show({}, { notes: 'Mounted both hooks', onOverride: () => {} });
    expect(screen.getByRole('button', { name: /Send to a manager instead/ })).toBeTruthy();
  });

  it('no override button when the caller does not offer one', () => {
    show({}, { notes: 'Mounted both hooks' });
    expect(screen.queryByRole('button', { name: /Send to a manager instead/ })).toBeNull();
  });
});

describe('completion proof files', () => {
  /** The dialog with a real (state-like) file list behind onFilesChange. */
  function setup() {
    const state = { files: [] as File[] };
    const onFilesChange = vi.fn((next: File[] | ((prev: File[]) => File[])) => {
      state.files = typeof next === 'function' ? next(state.files) : next;
      view.rerender(ui());
    });
    const ui = () => (
      <CompletionDialog task={{ id: 1, title: 'Find every size belt in CAD and prepare order sheet' }} notes="" onNotesChange={() => {}} link="" onLinkChange={() => {}}
        files={state.files} onFilesChange={onFilesChange} completing={false} onSubmit={() => {}} onClose={() => {}} />
    );
    const view = render(ui());
    return { state, view };
  }

  it('an invoice PDF attaches as a file and counts as proof', async () => {
    const { state } = setup();
    const pdf = new File(['%PDF-1.4 fake invoice'], 'invoice.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByLabelText('Add', { exact: false }), { target: { files: [pdf] } });
    await waitFor(() => expect(state.files).toEqual([pdf]));
    expect(screen.getByText('invoice.pdf')).toBeTruthy();
    expect((screen.getByRole('button', { name: /Mark done/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a file that is neither a photo nor a document is refused out loud', async () => {
    const { state } = setup();
    const exe = new File(['MZ'], 'installer.exe', { type: 'application/octet-stream' });
    fireEvent.change(screen.getByLabelText('Add', { exact: false }), { target: { files: [exe] } });
    await waitFor(() => expect(dialog.notify).toHaveBeenCalledWith(expect.stringMatching(/Only photos and documents/), 'error'));
    expect(state.files).toEqual([]);
  });

  it('dropping only an unsupported file is refused out loud instead of vanishing', async () => {
    const { state } = setup();
    const zip = new File(['PK'], 'parts.zip', { type: 'application/zip' });
    fireEvent.drop(screen.getByRole('dialog'), { dataTransfer: { files: [zip] } });
    await waitFor(() => expect(dialog.notify).toHaveBeenCalledWith(expect.stringMatching(/Only photos and documents/), 'error'));
    expect(state.files).toEqual([]);
  });

  it('pasting only an unsupported file is refused out loud instead of vanishing', async () => {
    const { state } = setup();
    const zip = new File(['PK'], 'parts.zip', { type: 'application/zip' });
    fireEvent.paste(screen.getByRole('dialog'), { clipboardData: { files: [zip] } });
    await waitFor(() => expect(dialog.notify).toHaveBeenCalledWith(expect.stringMatching(/Only photos and documents/), 'error'));
    expect(state.files).toEqual([]);
  });
});
