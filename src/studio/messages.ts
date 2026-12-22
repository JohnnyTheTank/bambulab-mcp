/** What Bambu Studio's command line reports, in plain words: exit codes and slicer warnings. */

/** What the command line's exit codes mean (libslic3r/Utils.hpp); the process exits with the low byte. */
export const EXIT_REASONS: Record<number, string> = {
  [-5]: "a settings file could not be read",
  [-6]: "the model file could not be read",
  [-9]: "copying the model failed",
  [-14]: "there is not enough memory for this model",
  [-15]: "the project cannot be switched to this printer",
  [-16]: "the project was made for a printer that cannot be replaced by this one",
  [-17]: "the process preset does not fit the printer",
  [-18]: "the project holds settings with invalid values",
  [-20]: "the bed of this printer is smaller than the process preset expects",
  [-21]: "arranging the model on the plate failed",
  [-22]: "turning the model for printing (auto_orient) failed",
  [-24]: "the project was saved by a newer version of Bambu Studio",
  [-25]: "the project uses features the command line does not support",
  [-50]: "the plate is empty or the model does not fit on it",
  [-51]: "the settings failed the slicer's own checks",
  [-52]: "the model extends over the edge of the bed",
  [-58]: "slicing took longer than Bambu Studio's own limit",
  [-59]: "the model has too many triangles",
  [-61]: "the filament cannot be printed on the chosen plate type",
  [-62]: "the filaments need temperatures that are too far apart for one plate",
  [-63]: "the objects are too close together to be printed one after the other",
  [-64]: "objects on the plate collide",
  [-65]: "a setting does not work with spiral vase mode",
  [-66]: "a filament cannot be assigned to a nozzle",
  [-67]: "only one TPU filament can be printed at a time",
  [-68]: "the filament cannot be printed with this nozzle",
  [-100]: "slicing the model failed",
  [-101]: "parts of the print run into each other, often an object and the prime tower",
  [-102]: "the print goes into an area this printer cannot reach with every nozzle",
  [-103]: "a filament cannot be printed as the first layer on this plate type",
  [-104]: "the print goes outside the printable area, usually through a support, brim or skirt",
  [-105]: "the print goes into the area the printer uses to check for clumped filament",
};

export function exitReason(code: number): string | undefined {
  for (const [value, reason] of Object.entries(EXIT_REASONS)) {
    if (Number(value) === code || (Number(value) & 0xff) === code) return reason;
  }
  return undefined;
}

/** The warnings a sliced file holds as keys (GCodeProcessor.hpp). `undefined`: not worth telling. */
const WARNINGS: Record<string, string | undefined> = {
  the_actual_nozzle_hrc_smaller_than_the_required_nozzle_hrc:
    "The filament needs a harder nozzle than the printer has; it wears this one out.",
  bed_temperature_too_high_than_filament:
    "The bed is hotter than the temperature at which the filament gets soft. In a closed printer the nozzle can clog: leave the door or lid open.",
  smooth_timelapse_without_prime_tower:
    "Smooth timelapse is on but the prime tower is off, which can cause print defects.",
  activate_long_retraction_when_cut:
    "Long retraction when the filament is cut is on; it saves filament but can clog the nozzle.",
  // Comes with every slice for these printers, also with timelapse off.
  not_support_traditional_timelapse: undefined,
  // Bambu Studio's window does not show this one either.
  not_generate_timelapse: undefined,
};

/** The warnings in slice_info.config (or one plate of it) as sentences; unknown ones as they are. */
export function sliceWarnings(xml: string): string[] {
  const keys = [...xml.matchAll(/<warning msg="([^"]*)"/g)].map((m) => decodeXml(m[1]!));
  return [
    ...new Set(keys.map((key) => (key in WARNINGS ? WARNINGS[key] : key)).filter((w) => w !== undefined)),
  ];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Attribute values hold `&amp;`, `&#10;` and the like. */
export const decodeXml = (text: string) =>
  text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[String(name).toLowerCase()]!;
    const point = dec ? Number(dec) : Number.parseInt(hex, 16);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : all;
  });
