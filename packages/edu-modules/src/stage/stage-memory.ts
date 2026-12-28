import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";

/** Most memory for everything a program draws or labels, as kept by the stages and as sent on. */
export const MAX_STAGE_BYTES = 512 * 1024 * 1024;
export const TOO_MUCH_ON_STAGE_MESSAGE =
  "Das Programm hat zu viele Bilder, Diagramme oder Beschriftungen erzeugt. Vielleicht enthält es eine Endlosschleife.";
/** Rough fixed cost of one canvas or plot. */
export const STAGE_OBJECT_BYTES = 8 * 1024;
/** Rough cost of one packet or plot series besides its data. */
export const RECORD_BYTES = 512;
export const PLOT_POINT_BYTES = 32;

export function textBytes(...texts: readonly (string | undefined)[]): number {
  return texts.reduce((sum, text) => sum + (text?.length ?? 0) * 2, 0);
}

export function packetBytes(packet: CommandBatchPacket): number {
  return (packet.rasters ?? []).reduce(
    (sum, raster) => sum + raster.byteLength,
    RECORD_BYTES +
      packet.ops.byteLength +
      packet.floats.byteLength +
      textBytes(...packet.strings),
  );
}
