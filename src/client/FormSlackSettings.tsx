import { canClaimWith, canTrackWith, FORM_SLACK_ANSWERS, type FormSlack } from "../shared/form-slack";
import type { FormField } from "../shared/public-forms";
import type { CollaborativeColumn } from "../shared/table-protocol";

export type SlackChannel = { id: string; name: string };

function PropertySelect({
  label,
  none,
  columns,
  value,
  onChange,
}: {
  label: string;
  none: string;
  columns: CollaborativeColumn[];
  value: string | null;
  onChange: (columnId: string | null) => void;
}) {
  return (
    <label>
      {label}
      <select value={value ?? ""} onChange={(event) => onChange(event.target.value || null)}>
        <option value="">{none}</option>
        {columns.map((column) => (
          <option key={column.id} value={column.id}>
            {column.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Sends each new response to a Slack channel, where people can claim it and move it along. */
export function FormSlackSettings({
  channels,
  columns,
  fields,
  value,
  problem,
  onChange,
}: {
  channels: SlackChannel[];
  columns: CollaborativeColumn[];
  fields: FormField[];
  value: FormSlack | null;
  problem: string | null;
  onChange: (value: FormSlack | null) => void;
}) {
  const unavailable = value && !channels.some((channel) => channel.id === value.channelId);
  const visible = value?.visibleColumnIds ?? [];
  if (!channels.length && !value)
    return <p>To post responses to Slack, first map a channel to this table&apos;s space in Slack settings.</p>;
  return (
    <fieldset>
      <legend>Slack</legend>
      {problem && <p>{problem}</p>}
      <label>
        Post new responses to
        <select
          value={value?.channelId ?? ""}
          onChange={(event) => {
            const channelId = event.target.value;
            onChange(
              channelId
                ? { personColumnId: null, statusColumnId: null, visibleColumnIds: [], ...value, channelId }
                : null,
            );
          }}
        >
          <option value="">Nowhere</option>
          {unavailable && <option value={value.channelId}>A channel that is no longer mapped</option>}
          {channels.map((channel) => (
            <option key={channel.id} value={channel.id}>
              #{channel.name}
            </option>
          ))}
        </select>
      </label>
      {value && (
        <>
          <PropertySelect
            label="Claim button sets"
            none="No Claim button"
            columns={columns.filter(canClaimWith)}
            value={value.personColumnId}
            onChange={(personColumnId) => onChange({ ...value, personColumnId })}
          />
          <PropertySelect
            label="Status menu sets"
            none="No status menu"
            columns={columns.filter(canTrackWith)}
            value={value.statusColumnId}
            onChange={(statusColumnId) => onChange({ ...value, statusColumnId })}
          />
          <p>
            Answers stay in NoteFlare unless you select them here. Everyone in the channel can read the ones you select,
            and the properties that Claim and Status set. Messages already in Slack keep their answers until their
            response changes.
          </p>
          {fields.map((field) => {
            const control = field.columnId === value.statusColumnId;
            const checked = control || visible.includes(field.columnId);
            return (
              <label key={field.columnId}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={control || (!checked && visible.length >= FORM_SLACK_ANSWERS)}
                  onChange={() =>
                    onChange({
                      ...value,
                      visibleColumnIds: checked
                        ? visible.filter((id) => id !== field.columnId)
                        : [...visible, field.columnId],
                    })
                  }
                />
                Show “{field.label}” in Slack
              </label>
            );
          })}
        </>
      )}
    </fieldset>
  );
}
