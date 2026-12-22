// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: GPL-3.0-or-later WITH LicenseRef-Bebeberloga-AppStore-exception

import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { pick } from "../../test/pick";
import { CodeInput } from "./CodeInput";

const cells = () => screen.getAllByRole<HTMLInputElement>("textbox");
const code = () =>
  cells()
    .map((cell) => cell.value)
    .join("");

describe("CodeInput: переходы между ячейками", () => {
  it("стрелки ← → ходят по ячейкам и не выходят за края", async () => {
    const user = userEvent.setup();
    render(<CodeInput label="Код" defaultValue="123" />);

    await user.click(pick(cells(), 1));
    await user.keyboard("{ArrowLeft}");
    expect(pick(cells(), 0)).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(pick(cells(), 0)).toHaveFocus();

    await user.click(pick(cells(), 5));
    await user.keyboard("{ArrowRight}");
    expect(pick(cells(), 5)).toHaveFocus();
    expect(code()).toBe("123");
  });

  it("Backspace в заполненной ячейке стирает её и всё правее, в пустой — предыдущую", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<CodeInput label="Код" defaultValue="123456" onChange={onChange} />);

    await user.click(pick(cells(), 2));
    await user.keyboard("{Backspace}");
    expect(onChange).toHaveBeenLastCalledWith("12");
    expect(pick(cells(), 2)).toHaveFocus();

    await user.keyboard("{Backspace}");
    expect(onChange).toHaveBeenLastCalledWith("1");
    expect(pick(cells(), 1)).toHaveFocus();
  });

  it("цифра в дальней ячейке встаёт сразу за уже введёнными", async () => {
    const user = userEvent.setup();
    render(<CodeInput label="Код" defaultValue="1" />);

    await user.click(pick(cells(), 4));
    await user.keyboard("7");

    expect(code()).toBe("17");
    expect(pick(cells(), 2)).toHaveFocus();
  });
});

describe("CodeInput: ввод без клавиатуры и состояния", () => {
  it("автозаполнение кладёт весь код в первую ячейку — он расходится по всем", () => {
    const onComplete = vi.fn();
    render(<CodeInput label="Код" onComplete={onComplete} />);
    expect(cells().map((cell) => cell.autocomplete)).toEqual([
      "one-time-code",
      ...Array.from({ length: 5 }, () => "off"),
    ]);

    fireEvent.change(pick(cells(), 0), { target: { value: "481516" } });

    expect(code()).toBe("481516");
    expect(onComplete).toHaveBeenCalledWith("481516");
  });

  it("цифра с экранной клавиатуры переводит к следующей ячейке", () => {
    render(<CodeInput label="Код" />);
    fireEvent.change(pick(cells(), 0), { target: { value: "7" } });
    expect(code()).toBe("7");
    expect(pick(cells(), 1)).toHaveFocus();
  });

  it("4 ячейки, фокус при появлении — в первой, код готов на четвёртой цифре", async () => {
    const onComplete = vi.fn();
    const user = userEvent.setup();
    render(<CodeInput aria-label="Код" length={4} autoFocus onComplete={onComplete} />);
    expect(cells()).toHaveLength(4);
    expect(pick(cells(), 0)).toHaveFocus();
    expect(screen.getByRole("group", { name: "Код" })).toBeInTheDocument();

    await user.keyboard("1234");
    expect(onComplete).toHaveBeenCalledExactlyOnceWith("1234");
  });

  it("неактивное поле не принимает ввод", () => {
    render(<CodeInput label="Код" defaultValue="12" isDisabled />);
    for (const cell of cells()) expect(cell).toBeDisabled();
  });
});
