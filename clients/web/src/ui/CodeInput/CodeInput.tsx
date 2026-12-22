// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: GPL-3.0-or-later WITH LicenseRef-Bebeberloga-AppStore-exception

import {
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import fieldStyles from "../Input/Input.module.css";
import { formatMessage, useUiStrings } from "../strings/UiProvider";
import { cx } from "../utils/cx";
import styles from "./CodeInput.module.css";

export interface CodeInputProps {
  /** Число ячеек: 6 (по умолчанию) или 4. */
  length?: 4 | 6;
  /** Подпись над ячейками. Без неё нужен `aria-label`. */
  label?: ReactNode;
  "aria-label"?: string;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  /** Все ячейки заполнены. */
  onComplete?: (value: string) => void;
  isDisabled?: boolean;
  isInvalid?: boolean;
  errorMessage?: ReactNode;
  autoFocus?: boolean;
  className?: string;
}

const DIGITS = /\d/g;
const ONE_DIGIT = /^\d$/;

type CodeCellsOptions = Required<Pick<CodeInputProps, "length" | "defaultValue">> &
  Pick<CodeInputProps, "value" | "onChange" | "onComplete">;

/** Значение кода и правила ввода: какая ячейка меняется и куда после этого уходит фокус. */
function useCodeCells(options: CodeCellsOptions) {
  const { length, onChange, onComplete } = options;
  const cells = useRef<(HTMLInputElement | null)[]>([]);
  const [inner, setInner] = useState(options.defaultValue.slice(0, length));
  const value = (options.value ?? inner).slice(0, length);

  const focusCell = (index: number) => {
    cells.current[Math.min(length - 1, Math.max(0, index))]?.focus();
  };

  const commit = (next: string) => {
    const digits = (next.match(DIGITS) ?? []).join("").slice(0, length);
    setInner(digits);
    onChange?.(digits);
    if (digits.length === length) onComplete?.(digits);
    return digits;
  };

  const setDigit = (index: number, digit: string) => {
    const chars = Array.from(value.padEnd(index, " ").slice(0, index));
    const next = commit(`${chars.join("")}${digit}${value.slice(index + 1)}`.replace(/ /g, ""));
    focusCell(next.length);
  };

  /** Заполненная ячейка стирается вместе со всем правее, из пустой стирается предыдущая. */
  const erase = (index: number) => {
    const from = value[index] ? index : index - 1;
    commit(value.slice(0, Math.max(0, from)));
    focusCell(from);
  };

  const onKeyDown = (index: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Backspace") erase(index);
    else if (event.key === "ArrowLeft") focusCell(index - 1);
    else if (event.key === "ArrowRight") focusCell(index + 1);
    else if (ONE_DIGIT.test(event.key)) setDigit(index, event.key);
    else return;
    event.preventDefault();
  };

  /** Ввод с экранной клавиатуры и автозаполнение приходят сюда, а не в onKeyDown. */
  const onText = (index: number, text: string) => {
    if (text.length > 1) commit(value.slice(0, index) + text);
    else if (ONE_DIGIT.test(text)) setDigit(index, text);
  };

  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    focusCell(commit(event.clipboardData.getData("text")).length);
  };

  const registerCell = (index: number, element: HTMLInputElement | null) => {
    cells.current[index] = element;
  };

  return { value, registerCell, onText, onKeyDown, onPaste };
}

interface CodeCellProps {
  ref: Ref<HTMLInputElement>;
  index: number;
  total: number;
  digit: string;
  onText: (text: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLInputElement>) => void;
  isDisabled?: boolean;
  isInvalid: boolean;
  autoFocus?: boolean;
}

/** Ячейка с одной цифрой: при фокусе цифра выделяется, чтобы следующая её заменила. */
function CodeCell({ index, total, digit, onText, isDisabled, isInvalid, ...input }: CodeCellProps) {
  const strings = useUiStrings();
  return (
    <input
      {...input}
      type="text"
      inputMode="numeric"
      autoComplete={index === 0 ? "one-time-code" : "off"}
      maxLength={1}
      value={digit}
      onChange={(event) => onText(event.target.value)}
      onFocus={(event) => event.target.select()}
      disabled={isDisabled}
      aria-label={formatMessage(strings.codeInput.cell, { index: index + 1, total })}
      aria-invalid={isInvalid || undefined}
      className={styles.cell}
    />
  );
}

/**
 * `CodeInput`: 6 (или 4) ячеек 44×52 с одной цифрой; ввод сам переходит к следующей, вставка
 * заполняет все, Backspace возвращает к предыдущей.
 */
export function CodeInput({
  length = 6,
  label,
  value: controlled,
  defaultValue = "",
  onChange,
  onComplete,
  isDisabled,
  isInvalid,
  errorMessage,
  autoFocus,
  className,
  "aria-label": ariaLabel,
}: CodeInputProps) {
  const labelId = useId();
  const errorId = useId();
  const { value, registerCell, onText, onKeyDown, onPaste } = useCodeCells({
    length,
    value: controlled,
    defaultValue,
    onChange,
    onComplete,
  });
  const invalid = isInvalid ?? Boolean(errorMessage);

  return (
    <div className={cx(fieldStyles.field, className)}>
      {label && (
        <span id={labelId} className={fieldStyles.label}>
          {label}
        </span>
      )}
      <div
        role="group"
        aria-label={ariaLabel}
        aria-labelledby={label ? labelId : undefined}
        aria-describedby={errorMessage ? errorId : undefined}
        className={styles.cells}
        data-invalid={invalid || undefined}
      >
        {Array.from({ length }, (_, index) => (
          <CodeCell
            key={index}
            ref={(element) => registerCell(index, element)}
            index={index}
            total={length}
            digit={value[index] ?? ""}
            onText={(text) => onText(index, text)}
            onKeyDown={(event) => onKeyDown(index, event)}
            onPaste={onPaste}
            isDisabled={isDisabled}
            isInvalid={invalid}
            autoFocus={autoFocus && index === 0}
          />
        ))}
      </div>
      {errorMessage && (
        <span id={errorId} className={fieldStyles.error}>
          {errorMessage}
        </span>
      )}
    </div>
  );
}
