import { NotImplementedException } from "@nestjs/common";
import { ExotelProvider } from "./exotel.provider";

describe("ExotelProvider skeleton", () => {
  const metrics = { now: jest.fn(() => 10) };

  it("registers configuration without pretending the provider is operational", async () => {
    const provider = new ExotelProvider(
      {
        get: jest.fn((key: string) =>
          key === "exotel.accountSid" || key === "exotel.apiKey" ? "configured" : undefined,
        ),
      } as never,
      metrics as never,
    );
    await expect(provider.health()).resolves.toEqual(
      expect.objectContaining({ provider: "EXOTEL", configured: true, healthy: false }),
    );
    expect(() => provider.listNumbers()).toThrow(NotImplementedException);
  });
});
