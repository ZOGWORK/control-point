// Tasks dialogs (Modern): Bruno bulk import and the proof-of-completion
// dialog. Same handlers/props as the Legacy versions.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, CheckCircle2, FileText, ImagePlus, Loader2, Sparkles, Trash2, X } from 'lucide-react';
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Label, Textarea,
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '../../../components/ui-kit';
import type { useTasksController } from '../../../components/tasks/useTasksController';
import { notify } from '../../../components/dialog';
import { allFilesFrom, isProofDocument, PROOF_FILE_ACCEPT, toWebImage } from '../../../utils/mediaFiles';

type Ctl = ReturnType<typeof useTasksController>;

export function BulkImportDialog({ ctl }: { ctl: Ctl }) {
  const preview = ctl.bulkPreview;
  return (
    <Dialog open={ctl.showBulk} onOpenChange={(o) => { if (!o) ctl.closeBulkModal(); }}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Sparkles className="size-4 text-accent" /> Paste a list</DialogTitle>
          <DialogDescription>Paste meeting notes, a chat log or a to-do dump. Bruno pulls out each task with assignees and due dates — review them before saving.</DialogDescription>
        </DialogHeader>
        {!preview ? (
          <div className="grid gap-2">
            <Label htmlFor="bulk-text" className="sr-only">Notes</Label>
            <Textarea
              id="bulk-text"
              value={ctl.bulkText}
              onChange={(e) => ctl.setBulkText(e.target.value)}
              className="min-h-44 font-mono text-xs"
              placeholder={'- Design intake prototype by Wed — build team\n- Order 2x goBILDA motors before the weekend\n- Sushil to review autonomous pathing code'}
            />
          </div>
        ) : (
          <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-border">
            <Table>
              <TableHeader><TableRow><TableHead>Task</TableHead><TableHead className="w-32">Status</TableHead><TableHead className="w-40">Assignee</TableHead><TableHead className="w-36">Due</TableHead><TableHead className="w-10"><span className="sr-only">Remove</span></TableHead></TableRow></TableHeader>
              <TableBody>
                {preview.map((row: any, i: number) => (
                  <TableRow key={i}>
                    <TableCell className="space-y-1">
                      <Input aria-label={`Task ${i + 1} title`} value={row.title || ''} onChange={(e) => ctl.updateBulkRow(i, { title: e.target.value })} className="h-8" />
                      <Input aria-label={`Task ${i + 1} description`} placeholder="Description" value={row.description || ''} onChange={(e) => ctl.updateBulkRow(i, { description: e.target.value })} className="h-8 text-xs" />
                    </TableCell>
                    <TableCell>
                      <Select value={row.status || 'todo'} onValueChange={(v) => ctl.updateBulkRow(i, { status: v })}>
                        <SelectTrigger size="sm" aria-label={`Task ${i + 1} status`}><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="todo">To do</SelectItem>
                          <SelectItem value="in-progress">In progress</SelectItem>
                          <SelectItem value="done">Done</SelectItem>
                        </SelectContent>
                      </Select>
                    </TableCell>
                    <TableCell>
                      <Select value={row.assigned_to ? String(row.assigned_to) : 'none'} onValueChange={(v) => ctl.updateBulkRow(i, { assigned_to: v === 'none' ? null : Number(v) })}>
                        <SelectTrigger size="sm" aria-label={`Task ${i + 1} assignee`}><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">Unassigned</SelectItem>
                          {ctl.bulkRoster.map((m: any) => <SelectItem key={m.id} value={String(m.id)}>{m.name}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </TableCell>
                    <TableCell><Input type="date" aria-label={`Task ${i + 1} due date`} value={row.due_date || ''} onChange={(e) => ctl.updateBulkRow(i, { due_date: e.target.value || null })} className="h-8" /></TableCell>
                    <TableCell><Button variant="ghost" size="icon-sm" aria-label={`Remove task ${i + 1}`} onClick={() => ctl.removeBulkRow(i)}><Trash2 /></Button></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {ctl.bulkError && <p role="alert" className="text-sm text-destructive">{ctl.bulkError}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={ctl.closeBulkModal}>Cancel</Button>
          {!preview ? (
            <Button disabled={!ctl.bulkText.trim() || ctl.bulkParsing} onClick={() => void ctl.handleBulkParse()}>
              {ctl.bulkParsing ? <Loader2 className="animate-spin" /> : <Sparkles />} Find tasks
            </Button>
          ) : (
            <Button disabled={!preview.length || ctl.bulkSaving} onClick={() => void ctl.handleBulkSave()}>
              {ctl.bulkSaving && <Loader2 className="animate-spin" />} Save {preview.length} task{preview.length === 1 ? '' : 's'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const MAX_FILES = 5;

/** What the task's proof setting asks for, under the dialog title. */
export const PROOF_HINTS: Record<string, string> = {
  photo: 'This task needs a photo as proof. Snap the finished work.',
  link: 'Link to the work (GitHub, Onshape, Colab…) or describe in detail where it was done.',
  note: 'Describe what was done: a sentence or two about the actual work.',
  none: 'No proof needed. Add a note if you like.',
  auto: 'Add a note, a link, or a file. Bruno checks it matches the task.',
};

/** Proof of completion (Modern). Bruno checks it before the finish counts
 *  (App runs the check); his follow-up question shows above the note. The
 *  override sends the finish straight to a manager, skipping his check. */
export function CompletionDialog({ task, notes, onNotesChange, link, onLinkChange, files, onFilesChange, completing, verifying = false, aiQuestion = null, onSubmit, onOverride, onClose }: {
  task: any; notes: string; onNotesChange: (v: string) => void;
  link: string; onLinkChange: (v: string) => void;
  files: File[];
  /** A state setter: takes the new list or an update of the current one. */
  onFilesChange: (next: File[] | ((prev: File[]) => File[])) => void;
  completing: boolean;
  /** Bruno is reading the proof. */
  verifying?: boolean;
  /** Bruno's follow-up question, answered in the note. */
  aiQuestion?: string | null;
  onSubmit: () => void;
  /** Skip Bruno's check: finish the task for a manager to review. */
  onOverride?: () => void;
  onClose: () => void;
}) {
  const imageFiles = useMemo(() => files.filter((f) => f.type.startsWith('image/')), [files]);
  const docFiles = useMemo(() => files.filter((f) => !f.type.startsWith('image/')), [files]);
  const previews = useMemo(() => imageFiles.map((f) => ({ file: f, url: URL.createObjectURL(f) })), [imageFiles]);
  useEffect(() => () => { for (const p of previews) URL.revokeObjectURL(p.url); }, [previews]);
  const [dragging, setDragging] = useState(false);
  // Photos still being turned into a web format: they hold a slot, and
  // "Mark done" waits for them so none is silently left out.
  const [pending, setPending] = useState(0);
  const pendingRef = useRef(0);
  const filesRef = useRef(files);
  filesRef.current = files;
  // Bumped when the dialog closes or moves to another task: a conversion
  // that finishes later is dropped instead of landing in the wrong task.
  const generation = useRef(0);
  useEffect(() => () => { generation.current += 1; pendingRef.current = 0; setPending(0); }, [task?.id]);
  const changePending = (by: number) => { pendingRef.current += by; setPending(pendingRef.current); };
  // Pasted, dropped or picked files, as formats every browser can show
  // (an iPhone HEIC is turned into a JPEG when this browser can read it).
  // Documents (an invoice, an order sheet) pass through as they are.
  // Only as many as there are free slots, one photo conversion at a time.
  // A file that isn't a photo or a document is refused out loud, never
  // silently dropped: that was the whole "I can't attach files" bug.
  const addFiles = async (incoming: File[]) => {
    const accepted = incoming.filter((f) => f.type.startsWith('image/') || isProofDocument(f));
    if (!accepted.length) {
      if (incoming.length) notify('Only photos and documents (PDF, spreadsheet, Word, or text) can be attached as proof.', 'error');
      return;
    }
    const slots = Math.max(0, MAX_FILES - filesRef.current.length - pendingRef.current);
    if (accepted.length > slots) notify(accepted.every((f) => f.type.startsWith('image/')) ? `Up to ${MAX_FILES} photos per task.` : `Up to ${MAX_FILES} files per task.`, 'error');
    const take = accepted.slice(0, slots);
    if (!take.length) return;
    const docs = take.filter((f) => !f.type.startsWith('image/'));
    const images = take.filter((f) => f.type.startsWith('image/'));
    if (docs.length) onFilesChange((prev) => [...prev, ...docs].slice(0, MAX_FILES));
    if (!images.length) return;
    const gen = generation.current;
    changePending(images.length);
    let failed = 0;
    for (const file of images) {
      const ready = await toWebImage(file);
      if (generation.current !== gen) return;
      changePending(-1);
      if (ready) onFilesChange((prev) => (prev.length < MAX_FILES ? [...prev, ready] : prev));
      else failed += 1;
    }
    if (failed) notify("Some photos are in a format browsers can't show (like HEIC). Save them as JPEG or PNG, or paste a screenshot.", 'error');
  };
  const noProof = task?.proof_requirement === 'none';
  const valid = (noProof || notes.trim().length > 0 || files.length > 0 || link.trim().length > 0) && pending === 0;
  const busy = completing || verifying;
  const hint = PROOF_HINTS[task?.proof_requirement] || PROOF_HINTS.auto;
  const photoInput = (camera: boolean) => (
    <input type="file" accept={camera ? 'image/*' : PROOF_FILE_ACCEPT} multiple={!camera} {...(camera ? { capture: 'environment' as const } : {})} className="sr-only"
      onChange={(e) => { void addFiles(Array.from(e.target.files || [])); e.target.value = ''; }} />
  );
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent
        onPaste={(e: React.ClipboardEvent) => {
          // Raw files, not pre-filtered: addFiles refuses unsupported ones
          // out loud instead of the paste vanishing silently.
          const found = allFilesFrom(e.clipboardData);
          if (found.length) { e.preventDefault(); void addFiles(found); }
        }}
        onDragOver={(e: React.DragEvent) => { if (Array.from(e.dataTransfer?.types || []).includes('Files')) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={(e: React.DragEvent) => { if (e.currentTarget === e.target) setDragging(false); }}
        onDrop={(e: React.DragEvent) => {
          // Raw files, and always preventDefault when files were dropped:
          // otherwise an unsupported drop navigates the browser to the file.
          const found = allFilesFrom(e.dataTransfer);
          setDragging(false);
          if (found.length) { e.preventDefault(); void addFiles(found); }
        }}
        className={dragging ? 'ring-2 ring-accent' : undefined}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><CheckCircle2 className="size-5 text-success" /> {task?.completion_mode === 'each' && !task?.__whole ? 'Mark your part done' : task?.__whole ? 'Finish for everyone' : 'Complete task'}</DialogTitle>
          <DialogDescription className="line-clamp-2">“{task?.title}”: {hint}{task?.completion_mode === 'each' && !task?.__whole ? ' Everyone assigned does their own; it’s done when all have.' : ''}</DialogDescription>
        </DialogHeader>
        {aiQuestion && (
          <div role="alert" className="flex gap-2 rounded-lg border border-accent/40 bg-accent/10 p-3 text-sm">
            <Sparkles className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
            <p><span className="font-medium">Bruno:</span> {aiQuestion} <span className="text-muted-foreground">Answer in the note below.</span></p>
          </div>
        )}
        <div className="grid gap-2">
          <Label htmlFor="complete-notes">What was done?</Label>
          <Textarea id="complete-notes" autoFocus value={notes} onChange={(e) => onNotesChange(e.target.value)} placeholder="e.g. Mounted both hooks, tested a full climb." />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="complete-link">Link <span className="font-normal text-muted-foreground">(optional: GitHub, Onshape, docs…)</span></Label>
          <Input id="complete-link" type="url" inputMode="url" value={link} onChange={(e) => onLinkChange(e.target.value)} placeholder="https://…" />
        </div>
        <div className="grid gap-2">
          <Label>Files <span className="font-normal text-muted-foreground">(up to {MAX_FILES} — photos or documents)</span></Label>
          <p className="text-xs text-muted-foreground">Paste a screenshot with {typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '') ? '⌘V' : 'Ctrl+V'}, drop photos or documents here, or pick them.</p>
          <div className="flex flex-wrap gap-2">
            {previews.map((p, i) => (
              <div key={p.url} className="relative size-16 overflow-hidden rounded-lg border border-border">
                <img src={p.url} alt={`Proof ${i + 1}`} className="size-full object-cover" />
                <button type="button" aria-label={`Remove photo ${i + 1}`} onClick={() => onFilesChange((prev) => prev.filter((f) => f !== p.file))}
                  className="absolute right-0.5 top-0.5 rounded-full bg-background/90 p-0.5"><X className="size-3" /></button>
              </div>
            ))}
            {docFiles.map((f) => (
              <div key={`${f.name}|${f.size}`} className="relative flex h-16 max-w-44 items-center gap-1.5 overflow-hidden rounded-lg border border-border bg-muted/40 px-2 text-xs">
                <FileText className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate" title={f.name}>{f.name}</span>
                <button type="button" aria-label={`Remove file ${f.name}`} onClick={() => onFilesChange((prev) => prev.filter((x) => x !== f))}
                  className="shrink-0 rounded-full bg-background/90 p-0.5"><X className="size-3" /></button>
              </div>
            ))}
            {Array.from({ length: pending }, (_, i) => (
              <div key={`pending-${i}`} role="status" aria-label="Preparing photo" className="flex size-16 items-center justify-center rounded-lg border border-border bg-muted">
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              </div>
            ))}
            {files.length + pending < MAX_FILES && (
              <>
                <label className="flex size-16 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border text-xs text-muted-foreground hover:bg-muted">
                  <ImagePlus className="size-4" /> Add
                  {photoInput(false)}
                </label>
                {/* Opens the camera on phones; a file picker elsewhere. */}
                <label className="flex size-16 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border text-center text-xs text-muted-foreground hover:bg-muted">
                  <Camera className="size-4" /> Camera
                  {photoInput(true)}
                </label>
              </>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          {onOverride && (
            <Button variant="ghost" onClick={onOverride} disabled={!valid || busy} title="Skip Bruno's check — a manager reviews this finish instead.">
              Send to a manager instead
            </Button>
          )}
          <Button onClick={onSubmit} disabled={!valid || busy}>{(busy || pending > 0) && <Loader2 className="animate-spin" />} {pending > 0 ? 'Preparing photos…' : verifying ? 'Bruno is checking…' : aiQuestion ? 'Send answer' : 'Mark done'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
