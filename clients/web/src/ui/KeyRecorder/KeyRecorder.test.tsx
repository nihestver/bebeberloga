// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: GPL-3.0-or-later WITH LicenseRef-Bebeberloga-AppStore-exception

import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { KeyRecorder } from "./KeyRecorder";

const field = () => screen.getByRole("group", { name: "Сочетание" });
const pressKeyM = () => fireEvent.keyDown(window, { code: "KeyM", key: "m", ctrlKey: true });

describe("KeyRecorder: когда запись заканчивается", () => {
  it("потеря фокуса окном останавливает запись: следующее нажатие не записывается", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<KeyRecorder label="Сочетание" value={null} onChange={onChange} />);

    await user.click(screen.getByRole("button", { name: "Записать" }));
    fireEvent.blur(window);

    expect(field()).not.toHaveAttribute("data-recording");
    pressKeyM();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("повторное нажатие кнопки останавливает запись", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<KeyRecorder label="Сочетание" value={null} onChange={onChange} />);

    await user.click(screen.getByRole("button", { name: "Записать" }));
    await user.click(screen.getByRole("button", { name: "Готово" }));

    expect(field()).not.toHaveAttribute("data-recording");
    pressKeyM();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("после размонтирования во время записи нажатия не перехватываются", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    const view = render(<KeyRecorder label="Сочетание" value={null} onChange={onChange} />);

    await user.click(screen.getByRole("button", { name: "Записать" }));
    view.unmount();

    // fireEvent возвращает false, если действие по умолчанию отменено.
    expect(pressKeyM()).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("KeyRecorder: состояния", () => {
  it("неактивное поле не включает запись; имя берётся из aria-label", async () => {
    const user = userEvent.setup();
    render(
      <KeyRecorder aria-label="Сочетание" value={null} onChange={() => undefined} isDisabled />,
    );

    expect(field()).toHaveAttribute("data-disabled", "true");
    expect(screen.getByRole("button", { name: "Записать" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Записать" }));
    expect(field()).not.toHaveAttribute("data-recording");
  });
});
