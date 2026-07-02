import { BookingValidator } from "./booking-validator";

describe("BookingValidator", () => {
  const appointments = {
    findAgent: jest.fn(),
    findContact: jest.fn(),
    findConversation: jest.fn(),
    findCall: jest.fn(),
  };
  const availability = { rulesForInstant: jest.fn() };
  const conflicts = { hasConflict: jest.fn() };
  const validator = new BookingValidator(
    appointments as never,
    availability as never,
    conflicts as never,
  );
  const context = {
    organizationId: "org-1",
    userId: "user-1",
    email: "owner@example.com",
    role: "OWNER" as const,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    appointments.findAgent.mockResolvedValue({ id: "agent-1", status: "ACTIVE" });
    conflicts.hasConflict.mockResolvedValue(false);
  });

  it("converts a customer timezone into the configured business availability timezone", async () => {
    availability.rulesForInstant.mockResolvedValue([
      {
        dayOfWeek: 4,
        startTime: "09:00",
        endTime: "17:00",
        timezone: "America/Toronto",
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 0,
      },
    ]);

    await expect(
      validator.validate({
        context,
        agentId: "agent-1",
        startTime: new Date("2026-07-02T20:00:00.000Z"),
        endTime: new Date("2026-07-02T20:30:00.000Z"),
        timezone: "America/Los_Angeles",
        status: "CONFIRMED",
      }),
    ).resolves.toBeUndefined();
    expect(conflicts.hasConflict).toHaveBeenCalled();
  });

  it("still rejects an instant outside the business availability window", async () => {
    availability.rulesForInstant.mockResolvedValue([
      {
        dayOfWeek: 4,
        startTime: "09:00",
        endTime: "17:00",
        timezone: "America/Toronto",
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 0,
      },
    ]);

    await expect(
      validator.validate({
        context,
        agentId: "agent-1",
        startTime: new Date("2026-07-02T23:00:00.000Z"),
        endTime: new Date("2026-07-02T23:30:00.000Z"),
        timezone: "America/Los_Angeles",
        status: "CONFIRMED",
      }),
    ).rejects.toThrow("outside configured availability");
  });
});
