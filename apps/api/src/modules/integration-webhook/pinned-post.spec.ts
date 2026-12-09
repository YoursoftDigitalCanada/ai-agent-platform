import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { postPinned, resolvePublicAddress } from "./pinned-post";

describe("pinned webhook connection", () => {
  it("refuses private addresses and literal private hosts", async () => {
    await expect(resolvePublicAddress("127.0.0.1")).rejects.toThrow("PrivateAddress");
    await expect(resolvePublicAddress("localhost.")).rejects.toThrow("PrivateAddress");
    await expect(resolvePublicAddress("[64:ff9b::7f00:1]")).rejects.toThrow("PrivateAddress");
    await expect(resolvePublicAddress("93.184.216.34")).resolves.toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("connects to the pinned address whatever the host name says, and sends the body once", async () => {
    let received = "";
    let hostHeader = "";
    const server = createServer((req, res) => {
      hostHeader = String(req.headers.host);
      req.on("data", (chunk) => (received += chunk));
      req.on("end", () => res.writeHead(204).end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      // "hooks.invalid" never resolves; only the pinned address can make this succeed.
      const result = await postPinned(new URL(`http://hooks.invalid:${port}/x`), { address: "127.0.0.1", family: 4 }, { "content-type": "application/json" }, '{"a":1}', 3000);
      expect(result.status).toBe(204);
      expect(received).toBe('{"a":1}');
      expect(hostHeader).toBe(`hooks.invalid:${port}`);
    } finally {
      server.close();
    }
  });
});
