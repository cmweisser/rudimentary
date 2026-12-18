import { ESLint } from "eslint";
import { expect, it } from "vitest";

it("requires handles at SDK call sites without banning legitimate string routing", async () => {
  const source = `
    import { defineSignal, defineTopic, z } from "../src/sdk/index.ts";
    import type { JobContext, StateContext, WorkflowRef } from "../src/sdk/index.ts";
    import type { Bus } from "../src/core/bus.ts";
    declare const state: StateContext<string, unknown, unknown>;
    declare const job: JobContext<unknown>;
    declare const child: WorkflowRef<{ n: number }>;
    declare const bus: Bus;
    declare const lane: string;
    const schema = z.object({ n: z.number() });
    const topic = defineTopic({ name: "example.topic", schema });
    const ready = defineSignal({ name: "ready", schema });
    const payload = { n: 1 };
    const { publish } = job;
    const { event, signal } = state.wait;
    const { start } = state.routines;

    publish(topic, payload);
    state.publish(topic, payload);
    event(topic, { where: { n: 1 } });
    start(child, { input: payload });
    signal(ready);
    state.signalCommand(ready);
    signal("finished");
    signal(\`ready-\${lane}\`, { schema });
    bus.publish("example.topic", payload, "source");
    const other = { event: <T>(name: string): T | undefined => undefined };
    other.event<number>("unrelated");

    publish("example.topic", payload); // reject: topic
    state.publish(topic.name, payload); // reject: topic
    state.wait["event"](topic.name); // reject: topic
    start(child.name, { input: payload }); // reject: workflow
    event<{ n: number }>(topic); // reject: generic
    event<{ n: number }>("example.topic"); // reject: generic
    signal("ready", { schema }); // reject: signal
    signal<{ n: number }>(lane, { schema }); // reject: generic
  `;
  // Use an included example path so ESLint's project service applies the real config.
  const [result] = await new ESLint().lintText(source, { filePath: "examples/workflows.ts" });
  expect(result?.fatalErrorCount).toBe(0);
  expect(result?.messages.filter(({ ruleId }) => ruleId === "sdk/prefer-handles")
    .map(({ line, messageId }) => [line, messageId]))
    .toEqual(source.split("\n").flatMap((line, i) => {
      const marker = /\/\/ reject: (\w+)/u.exec(line);
      return marker ? [[i + 1, marker[1]]] : [];
    }));
});
