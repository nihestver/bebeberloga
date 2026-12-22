// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: GPL-3.0-or-later WITH LicenseRef-Bebeberloga-AppStore-exception

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MiniPlayer, type MiniPlayerProps } from "./MiniPlayer";

/** Область 1000×600; карточка 320×180, её положение задаёт тест: jsdom раскладку не считает. */
const area = document.createElement("div");
area.getBoundingClientRect = () => new DOMRect(200, 100, 1000, 600);
let cardAt = { x: 0, y: 0 };
const capture = vi.fn();

const card = () => screen.getByRole("group", { name: "Мини-плеер" });
const header = () => {
  const element = card().querySelector<HTMLElement>(".header");
  if (!element) throw new Error("нет шапки");
  return element;
};

function renderPlayer(props: Partial<MiniPlayerProps> = {}) {
  const onCornerChange = vi.fn();
  render(
    <MiniPlayer
      title="посиделки"
      onReturn={() => undefined}
      onCornerChange={onCornerChange}
      {...props}
    >
      Ваш стрим идёт
    </MiniPlayer>,
  );
  card().getBoundingClientRect = () => new DOMRect(cardAt.x, cardAt.y, 320, 180);
  return onCornerChange;
}

describe("MiniPlayer: перетаскивание", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockReturnValue(area);
    HTMLElement.prototype.setPointerCapture = capture;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
  });

  it("карточка следует за указателем, а после отпускания прилипает к углу", () => {
    const onCornerChange = renderPlayer();

    fireEvent.pointerDown(header(), { button: 0, pointerId: 7, clientX: 900, clientY: 500 });
    expect(capture).toHaveBeenCalledWith(7);
    fireEvent.pointerMove(header(), { clientX: 400, clientY: 180 });
    expect(card()).toHaveAttribute("data-dragging", "true");
    expect(card()).toHaveStyle({ transform: "translate(-500px, -320px)" });
    expect(onCornerChange).not.toHaveBeenCalled();

    cardAt = { x: 260, y: 130 };
    fireEvent.pointerUp(header());

    expect(onCornerChange.mock.calls).toEqual([["top-left"]]);
    expect(card()).toHaveAttribute("data-corner", "top-left");
    expect(card()).not.toHaveAttribute("data-dragging");
    expect(card().style.transform).toBe("");
  });

  it("прерванный жест тоже заканчивается в углу", () => {
    const onCornerChange = renderPlayer();
    fireEvent.pointerDown(header(), { button: 0, clientX: 900, clientY: 500 });
    cardAt = { x: 850, y: 130 };
    fireEvent.pointerCancel(header());
    expect(onCornerChange.mock.calls).toEqual([["top-right"]]);
  });

  it("не основной кнопкой не тащится; без нажатия движение ничего не меняет", () => {
    const onCornerChange = renderPlayer();
    fireEvent.pointerDown(header(), { button: 2, clientX: 900, clientY: 500 });
    fireEvent.pointerMove(header(), { clientX: 400, clientY: 180 });
    expect(card()).not.toHaveAttribute("data-dragging");
    cardAt = { x: 260, y: 130 };
    fireEvent.pointerUp(header());
    expect(onCornerChange).not.toHaveBeenCalled();
  });
});

describe("MiniPlayer: угол и содержимое", () => {
  it("угол, заданный снаружи, сам не меняется — только сообщает о выборе", () => {
    const onCornerChange = renderPlayer({ corner: "top-left" });
    fireEvent.keyDown(screen.getByRole("button", { name: /Перенести мини-плеер/ }), {
      key: "ArrowRight",
    });
    expect(onCornerChange).toHaveBeenCalledWith("top-right");
    expect(card()).toHaveAttribute("data-corner", "top-left");
  });

  it("нижняя полоса есть, только если есть имя или кнопки", () => {
    renderPlayer({ caption: "Миша" });
    expect(screen.getByText("Миша").closest(".footer")).not.toBeNull();
    expect(card().querySelector(".actions")).toBeNull();
  });

  it("без имени и кнопок нижней полосы нет", () => {
    renderPlayer();
    expect(card().querySelector(".footer")).toBeNull();
  });
});
