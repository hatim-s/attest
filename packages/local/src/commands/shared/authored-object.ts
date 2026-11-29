/** Allows a builder to add optional fields before handing off the readonly resource. */
type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };

export type { Mutable };
