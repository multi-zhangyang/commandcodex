import type { WorkerDriver } from "../types.js";

export type { WorkerDriver };

/**
 * Registry of available worker CLI drivers.
 */
export class DriverRegistry {
  private readonly drivers = new Map<string, WorkerDriver>();

  register(driver: WorkerDriver): void {
    this.drivers.set(driver.name, driver);
  }

  get(name: string): WorkerDriver {
    const driver = this.drivers.get(name);
    if (!driver) {
      const available = Array.from(this.drivers.keys()).join(", ");
      throw new Error(
        `Unknown worker driver "${name}". Available drivers: ${available || "(none)"}`,
      );
    }
    return driver;
  }

  list(): string[] {
    return Array.from(this.drivers.keys());
  }
}
