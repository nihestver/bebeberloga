// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: GPL-3.0-or-later WITH LicenseRef-Bebeberloga-AppStore-exception

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Select, type SelectOption } from "./Select";

const options: SelectOption[] = [
  { id: "click", label: "По клику" },
  { id: "hover", label: "При наведении" },
  { id: "always", label: "Всегда" },
];

const many: SelectOption[] = Array.from({ length: 12 }, (_, index) => ({
  id: `m${index + 1}`,
  label: `Микрофон ${index + 1}`,
}));

describe("Select: клавиатура", () => {
  it("открывается с клавиатуры, стрелки двигают фокус, Enter выбирает", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Select label="Спойлеры" options={options} defaultValue="click" onChange={onChange} />);

    await user.tab();
    const trigger = screen.getByRole("button", { name: /Спойлеры/ });
    expect(trigger).toHaveFocus();

    await user.keyboard("{Enter}");
    const listbox = await screen.findByRole("listbox");
    const items = within(listbox).getAllByRole("option");
    expect(items).toHaveLength(3);
    // Фокус встаёт на выбранный вариант; у него галочка.
    expect(items[0]).toHaveFocus();
    expect(items[0]).toHaveAttribute("aria-selected", "true");

    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(items[2]).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(items[1]).toHaveFocus();

    await user.keyboard("{Enter}");

    expect(onChange).toHaveBeenCalledWith("hover");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent("При наведении");
    // Фокус возвращается на поле после закрытия списка (на следующем кадре).
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("Esc закрывает список, ничего не меняя, и возвращает фокус на поле", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Select label="Спойлеры" options={options} defaultValue="click" onChange={onChange} />);

    await user.tab();
    await user.keyboard("{ArrowDown}");
    await screen.findByRole("listbox");
    await user.keyboard("{ArrowDown}{Escape}");

    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: /Спойлеры/ })).toHaveFocus());
  });

  it("набор первых букв переносит фокус на вариант", async () => {
    const user = userEvent.setup();
    render(<Select label="Спойлеры" options={options} />);

    await user.tab();
    await user.keyboard("{Enter}");
    await screen.findByRole("listbox");
    await user.keyboard("В");

    expect(screen.getByRole("option", { name: "Всегда" })).toHaveFocus();
  });

  it("если вариантов больше 10, появляется поиск по вводу", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Select label="Микрофон" options={many} onChange={onChange} />);

    await user.tab();
    await user.keyboard("{Enter}");
    const search = await screen.findByRole("searchbox");
    expect(search).toHaveFocus();
    expect(screen.getAllByRole("option")).toHaveLength(12);

    await user.keyboard("12");
    expect(screen.getAllByRole("option")).toHaveLength(1);

    await user.keyboard("{ArrowDown}{Enter}");
    expect(onChange).toHaveBeenCalledWith("m12");
  });

  it("у короткого списка поиска нет", async () => {
    const user = userEvent.setup();
    render(<Select label="Спойлеры" options={options} />);

    await user.click(screen.getByRole("button", { name: /Спойлеры/ }));
    await screen.findByRole("listbox");

    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  });
});

describe("Select: поле и форма", () => {
  it("выбор мышью закрывает список, сообщает id и попадает в форму", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    const { container } = render(
      <form>
        <Select label="Спойлеры" name="spoilers" options={options} onChange={onChange} />
      </form>,
    );
    const field = screen.getByRole("button", { name: /Спойлеры/ });
    expect(field).toHaveTextContent("Выбери вариант");

    await user.click(field);
    await user.click(await screen.findByRole("option", { name: "Всегда" }));

    expect(onChange.mock.calls).toEqual([["always"]]);
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(field).toHaveTextContent("Всегда");
    const form = container.querySelector("form");
    expect(new FormData(form ?? undefined).get("spoilers")).toBe("always");
  });

  it("обязательное поле с ошибкой: звёздочка скрыта от диктора, ошибка и пояснение привязаны", () => {
    render(
      <Select
        label="Действие"
        isRequired
        options={options}
        description="Что сделать с участником"
        errorMessage="Выбери действие"
      />,
    );
    expect(screen.getByText("*")).toHaveAttribute("aria-hidden", "true");
    const field = screen.getByRole("button", { name: /Действие/ });
    expect(field).toHaveAccessibleDescription(/Что сделать с участником.*Выбери действие/);
  });

  it("неактивное поле не открывается", async () => {
    const user = userEvent.setup();
    render(<Select label="Спойлеры" options={options} isDisabled />);
    const field = screen.getByRole("button", { name: /Спойлеры/ });
    expect(field).toBeDisabled();
    await user.click(field);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("Select: варианты", () => {
  it("пояснение, неактивный вариант и галочка у выбранного", async () => {
    const user = userEvent.setup();
    render(
      <Select
        aria-label="Микрофон"
        defaultValue="usb"
        options={[
          { id: "usb", label: "USB", description: "По умолчанию в системе" },
          { id: "line", label: "Линейный", isDisabled: true },
        ]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Микрофон/ }));
    const usb = await screen.findByRole("option", { name: "USB" });
    expect(usb).toHaveAccessibleDescription("По умолчанию в системе");
    expect(usb).toHaveAttribute("aria-selected", "true");
    expect(usb.querySelector(".check")).not.toBeNull();
    const line = screen.getByRole("option", { name: "Линейный" });
    expect(line).toHaveAttribute("aria-disabled", "true");
    expect(line.querySelector(".check")).toBeNull();
  });

  it("поиск без совпадений говорит, что ничего не найдено", async () => {
    const user = userEvent.setup();
    render(<Select label="Микрофон" options={many} />);
    await user.click(screen.getByRole("button", { name: /Микрофон/ }));
    await user.type(await screen.findByRole("searchbox"), "ю");
    expect(await screen.findByText("Ничего не нашлось")).toBeInTheDocument();
  });
});
