// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: GPL-3.0-or-later WITH LicenseRef-Bebeberloga-AppStore-exception

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { pick } from "../../test/pick";
import { ColorSwatches, defaultSwatches } from "./ColorSwatches";

const color = defaultSwatches[4] ?? "";
const other = defaultSwatches[10] ?? "";
const pipette = () => screen.getByRole("button", { name: "Свой цвет" });

describe("ColorSwatches: свой цвет", () => {
  it("пипетка открывает окно с палитрой, оттенком и кодом; код отдаёт цвет #RRGGBB", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<ColorSwatches label="Цвет роли" value={color} onChange={onChange} />);

    await user.click(pipette());
    expect(await screen.findByRole("dialog", { name: "Свой цвет" })).toBeInTheDocument();
    // Палитра — два ползунка (насыщенность и яркость), оттенок — третий; видим для диктора один из пары.
    expect(screen.getAllByRole("slider", { hidden: true })).toHaveLength(3);

    const hex = screen.getByRole("textbox", { name: "Код цвета" });
    await user.clear(hex);
    await user.type(hex, `${other}{Enter}`);
    expect(onChange).toHaveBeenLastCalledWith(other);
  });

  it("Esc закрывает окно и возвращает фокус на пипетку", async () => {
    const user = userEvent.setup();
    render(<ColorSwatches label="Цвет роли" value={color} onChange={() => undefined} />);

    await user.click(pipette());
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(pipette()).toHaveFocus());
  });

  it("allowCustom={false} убирает пипетку", () => {
    render(
      <ColorSwatches
        aria-label="Цвет баннера"
        value={color}
        onChange={() => undefined}
        allowCustom={false}
      />,
    );
    expect(screen.getByRole("group", { name: "Цвет баннера" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Свой цвет" })).toBeNull();
  });
});

describe("ColorSwatches: образцы", () => {
  it("неактивный блок не меняет цвет", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<ColorSwatches label="Цвет роли" value={color} onChange={onChange} isDisabled />);

    expect(pipette()).toBeDisabled();
    await user.click(pick(screen.getAllByRole("option"), 7));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("показывает переданный набор вместо образцов по умолчанию", () => {
    render(
      <ColorSwatches
        label="Цвет роли"
        value={color}
        onChange={() => undefined}
        swatches={defaultSwatches.slice(0, 3)}
      />,
    );
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });
});
