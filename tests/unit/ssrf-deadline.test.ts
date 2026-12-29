import { describe, expect, it } from "@jest/globals";
import net, { type AddressInfo } from "node:net";
import { sendPinnedWebhookRequest } from "@/worker/ssrf-fetch";

describe("webhook request deadline", () => {
  it("times out a receiver that keeps trickling headers", async () => {
    const sockets: net.Socket[] = [];
    const timers: NodeJS.Timeout[] = [];

    // Sends a header line every 50ms and only finishes after 1.5s.
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => undefined);
      socket.write("HTTP/1.1 200 OK\r\n");
      let line = 0;
      const drip = setInterval(() => socket.write(`X-Drip-${line++}: a\r\n`), 50);
      const finish = setTimeout(() => {
        clearInterval(drip);
        socket.end("Content-Length: 0\r\n\r\n");
      }, 1_500);
      timers.push(drip, finish);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      await expect(
        sendPinnedWebhookRequest({
          url: `http://127.0.0.1:${port}/slow`,
          body: Buffer.from("{}"),
          headers: { "Content-Type": "application/json" },
          nodeEnv: "development",
          allowLocalhost: true,
          timeoutMs: 300,
        }),
      ).rejects.toThrow(/timed out/i);
    } finally {
      timers.forEach(clearTimeout);
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});