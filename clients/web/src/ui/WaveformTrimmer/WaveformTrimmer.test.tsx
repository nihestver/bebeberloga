// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: GPL-3.0-or-later WITH LicenseRef-Bebeberloga-AppStore-exception

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { WAVEFORM_WIDTH, WaveformTrimmer, type WaveformTrimmerProps } from "./WaveformTrimmer";

function renderTrimmer(props: Partial<WaveformTrimmerProps> = {}) {
  const { container } = render(
    <WaveformTrimmer
      peaks={[0.2, 0.8, 0.5, 0.9]}
      duration={10}
      value={[2, 7]}
      onChange={() => undefined}
      {...props}
    />,
  );
  const clip = container.querySelector("clipPath rect");
  return {
    container,
    clip: { x: Number(clip?.getAttribute("x")), width: Number(clip?.getAttribute("width")) },
  };
}

describe("WaveformTrimmer: волна", () => {
  it("выделен ровно выбранный участок, столбики рисуются дважды: фон и выделение", () => {
    const { container, clip } = renderTrimmer();
    expect(clip.x).toBeCloseTo(WAVEFORM_WIDTH * 0.2);
    expect(clip.width).toBeCloseTo(WAVEFORM_WIDTH * 0.5);
    expect(container.querySelectorAll(".peaks rect")).toHaveLength(4);
    expect(container.querySelectorAll(".selected rect")).toHaveLength(4);
    const id = container.querySelector("clipPath")?.id ?? "";
    expect(container.querySelector(".selected")).toHaveAttribute("clip-path", `url(#${id})`);
  });

  it("громкость вне 0…1 обрезается, тихий столбик остаётся виден", () => {
    const { container } = renderTrimmer({ peaks: [-1, 0, 5] });
    const heights = [...container.querySelectorAll(".peaks rect")].map((bar) =>
      Number(bar.getAttribute("height")),
    );
    expect(heights).toEqual([2, 2, 64]);
  });

  it("запись нулевой длины не ломает разметку", () => {
    const { clip } = renderTrimmer({ duration: 0, value: [0, 0], peaks: [] });
    expect(clip).toEqual({ x: 0, width: 0 });
  });
});

describe("WaveformTrimmer: управление", () => {
  it("без предела в подписи — длительность записи; при проигрывании кнопка останавливает", async () => {
    const onPlayToggle = vi.fn();
    const user = userEvent.setup();
    renderTrimmer({ isPlaying: true, onPlayToggle });
    expect(screen.getByText("0:05.0 / 0:10")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    expect(onPlayToggle).toHaveBeenCalledTimes(1);
  });

  it("неактивный: ручки и кнопка выключены", () => {
    renderTrimmer({ isDisabled: true });
    for (const handle of screen.getAllByRole("slider")) expect(handle).toBeDisabled();
    expect(screen.getByRole("button", { name: "Прослушать фрагмент" })).toBeDisabled();
  });
});
