import { Button, cn, Input, Switch, toast, useHoverCapable } from "@folio/ui";
import { Pencil, Plus, Trash2 } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { type SkillItem, skillsQuery, skillVersionsQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { deleteSkill, restoreSkill, saveSkill, setSkillEnabled } from "@/lib/server/assistant";
import { ICON_BUTTON, TEXTAREA_CLASS } from "./sheet-styles";

// The assistant's skills, the procedures it follows for recurring jobs: who wrote each, when it was
// last followed, and the owner's hand on them. An edit is a new version the owner can go back from.

const SKILL_NAME_MAX = 64;

function useSkillWrite<V>(write: (vars: V) => Promise<unknown>, onDone?: () => void) {
  const t = useTranslations("Assistant");
  const queryClient = useQueryClient();
  const errorText = useErrorText();
  return useMutation({
    mutationFn: write,
    onSuccess: () => onDone?.(),
    onError: (error) => toast.error(errorText(error, t("memorySaveFailed"))),
    onSettled: () => invalidateFor(queryClient, "assistant.memory"),
  });
}

export function SkillsTab() {
  const t = useTranslations("Assistant");
  const { data: skills } = useSuspenseQuery(skillsQuery());
  const [editing, setEditing] = useState<string | null>(null);
  const remove = useSkillWrite((id: string) => deleteSkill({ data: { id } }));
  const toggle = useSkillWrite((data: { id: string; enabled: boolean }) =>
    setSkillEnabled({ data }),
  );

  return (
    <div className="flex flex-col gap-4 pt-4">
      <div className="flex justify-end">
        <button
          type="button"
          aria-label={t("addSkill")}
          onClick={() => setEditing("new")}
          className={ICON_BUTTON}
        >
          <Plus />
        </button>
      </div>
      {editing === "new" ? <SkillEditor onDone={() => setEditing(null)} /> : null}
      {skills.length === 0 && editing !== "new" ? (
        <p className="py-8 text-center text-muted-foreground text-sm">{t("skillsEmpty")}</p>
      ) : (
        <ul className="flex flex-col">
          {skills.map((skill) =>
            editing === skill.id ? (
              <li key={skill.id} className="flex flex-col gap-4 py-3">
                <SkillEditor skill={skill} onDone={() => setEditing(null)} />
                <SkillVersions id={skill.id} />
              </li>
            ) : (
              <SkillRow
                key={skill.id}
                skill={skill}
                onEdit={() => setEditing(skill.id)}
                onDelete={() => remove.mutate(skill.id)}
                onToggle={(enabled) => toggle.mutate({ id: skill.id, enabled })}
                busy={
                  (remove.isPending && remove.variables === skill.id) ||
                  (toggle.isPending && toggle.variables?.id === skill.id)
                }
              />
            ),
          )}
        </ul>
      )}
    </div>
  );
}

function SkillRow({
  skill,
  onEdit,
  onDelete,
  onToggle,
  busy,
}: {
  skill: SkillItem;
  onEdit: () => void;
  onDelete: () => void;
  onToggle: (enabled: boolean) => void;
  busy: boolean;
}) {
  const t = useTranslations("Assistant");
  const format = useFormatter();
  const hoverCapable = useHoverCapable();
  const meta = [
    t(`skillWrittenBy.${skill.writtenBy}`),
    skill.lastUsedAt === null
      ? t("skillNeverUsed")
      : t("skillLastUsed", {
          date: format.dateTime(skill.lastUsedAt, { month: "short", day: "numeric" }),
        }),
  ];
  return (
    <li className="group flex items-start gap-3 py-3" data-skill={skill.id}>
      <div className={cn("min-w-0 flex-1", !skill.enabled && "opacity-60")}>
        <p className="break-words font-medium text-sm">
          <Sensitive className="max-w-full">{skill.name}</Sensitive>
        </p>
        <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground text-sm">
          <Sensitive className="max-w-full">{skill.description}</Sensitive>
        </p>
        <p className="mt-1 text-muted-foreground text-xs">{meta.join(" · ")}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <div
          className={cn(
            "flex gap-1 transition-opacity",
            hoverCapable && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
          )}
        >
          <button
            type="button"
            aria-label={t("editSkill")}
            onClick={onEdit}
            className={ICON_BUTTON}
          >
            <Pencil />
          </button>
          <button
            type="button"
            aria-label={t("deleteSkill")}
            onClick={onDelete}
            disabled={busy}
            className={ICON_BUTTON}
          >
            <Trash2 />
          </button>
        </div>
        <Switch
          checked={skill.enabled}
          onCheckedChange={onToggle}
          ariaLabel={`${t("skillEnabled")}: ${skill.name}`}
        />
      </div>
    </li>
  );
}

function SkillEditor({ skill, onDone }: { skill?: SkillItem; onDone: () => void }) {
  const t = useTranslations("Assistant");
  const tc = useTranslations("Common");
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [body, setBody] = useState(skill?.body ?? "");
  const save = useSkillWrite(
    () =>
      saveSkill({
        data: {
          ...(skill && { id: skill.id }),
          name: name.trim(),
          description: description.trim(),
          body: body.trim(),
        },
      }),
    onDone,
  );
  const ready = name.trim() !== "" && description.trim() !== "" && body.trim() !== "";

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) save.mutate(undefined);
      }}
    >
      <Input
        value={name}
        onChange={setName}
        placeholder={t("skillName")}
        aria-label={t("skillName")}
        maxLength={SKILL_NAME_MAX}
      />
      <textarea
        aria-label={t("skillDescription")}
        value={description}
        onChange={(event) => setDescription(event.target.value)}
        placeholder={t("skillDescription")}
        className={TEXTAREA_CLASS}
      />
      <textarea
        aria-label={t("skillBody")}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        placeholder={t("skillBody")}
        className={cn(TEXTAREA_CLASS, "min-h-40 font-mono")}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone} disabled={save.isPending}>
          {tc("cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={!ready || save.isPending}>
          {tc("save")}
        </Button>
      </div>
    </form>
  );
}

function SkillVersions({ id }: { id: string }) {
  const t = useTranslations("Assistant");
  const format = useFormatter();
  const { data: versions = [] } = useQuery(skillVersionsQuery(id));
  const restore = useSkillWrite((version: number) => restoreSkill({ data: { id, version } }));
  // The newest is what the editor shows.
  const earlier = versions.slice(1);
  if (earlier.length === 0) return null;
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium text-muted-foreground text-xs">{t("skillVersions")}</h3>
      <ul className="flex flex-col">
        {earlier.map((version) => (
          <li key={version.version} className="flex items-center gap-3 py-1">
            <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
              {t("skillVersion", {
                version: version.version,
                who: t(`skillWrittenBy.${version.writtenBy}`),
                date: format.dateTime(version.updatedAt, {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                }),
              })}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={restore.isPending}
              onClick={() => restore.mutate(version.version)}
            >
              {t("skillRestore")}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
