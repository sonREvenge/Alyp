import React, { useState } from "react";

export function NumberSetting({
  label,
  className,
  value,
  onChange,
  min = 0,
  max,
  step = 1,
  minNonzero,
  validate,
  disabled,
}) {
  const [draft, setDraft] = useState(null);
  const invalid = Boolean(draft?.error && !draft.restored);
  const errorId = React.useId();
  const rangeError = minNonzero
    ? `Enter 0 or a number from ${minNonzero} to ${max}.`
    : max === undefined
      ? `Enter a number of at least ${min}.`
      : `Enter a number from ${min} to ${max}.`;

  return (
    <div className={className}>
      <label>
        {label}
        <input
          type="number"
          {...{ min, max, step, disabled }}
          value={draft?.text ?? value}
          aria-invalid={invalid || undefined}
          aria-describedby={draft?.error ? errorId : undefined}
          onChange={(event) => {
            const input = event.currentTarget;
            const number = input.valueAsNumber;
            let error;
            if (!Number.isFinite(number)) error = "Enter a number.";
            else if (
              input.validity.rangeUnderflow ||
              input.validity.rangeOverflow ||
              (minNonzero && number !== 0 && number < minNonzero)
            )
              error = rangeError;
            else if (input.validity.stepMismatch)
              error =
                step === 1
                  ? "Enter a whole number."
                  : `Use increments of ${step}.`;
            else error = validate?.(number);
            setDraft({ text: input.value, error });
            if (!error) onChange(number);
          }}
          onBlur={() =>
            setDraft(invalid ? { error: draft.error, restored: true } : null)
          }
          onKeyDown={(event) => {
            if (event.key === "Escape" && draft) {
              event.stopPropagation();
              setDraft(null);
            }
          }}
        />
      </label>
      {draft?.error && (
        <p id={errorId} className="field-error" role="status">
          {draft.restored && "Previous value kept. "}
          {draft.error}
        </p>
      )}
    </div>
  );
}
