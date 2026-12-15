import { describe, expect, it } from "vite-plus/test";

import { collectThreadOutputs } from "./ThreadDetailsOutputs.logic";

const file = (id: string) => ({ type: "file", id, name: `${id}.md` });
const image = (id: string) => ({ type: "image", id, name: `${id}.png` });

describe("collectThreadOutputs", () => {
  it("lists the agent's attached files and images newest first, once each", () => {
    const outputs = collectThreadOutputs([
      { item: { type: "user_message", attachments: [file("upload")] } },
      { item: { type: "assistant_message", attachments: [file("report"), image("chart")] } },
      { item: { type: "command_execution" } },
      {
        item: {
          type: "assistant_message",
          attachments: [image("chart"), { type: "video-note", id: "newer-kind" }, file("notes")],
        },
      },
    ]);
    expect(outputs.map(({ kind, attachment }) => [kind, attachment.id])).toEqual([
      ["image", "chart"],
      ["file", "notes"],
      ["file", "report"],
    ]);
  });
});
