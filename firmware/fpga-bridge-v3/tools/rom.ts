// Shared by the table generators (tools/gen_*.ts): Verilog ROM text and Python-style rounding, so
// the generated files stay byte for byte what the first (Python) generators wrote.

/** Rounds half to even, like Python's round() and numpy's round(). */
export function roundEven(x: number): number {
  if (Math.abs(x % 1) === 0.5) return 2 * Math.round(x / 2);
  return Math.round(x);
}

/** A synchronous ROM: `case (a)` with one `q <= value` a line, values masked to dw bits. */
export function rom(name: string, aw: number, dw: number, values: (number | bigint)[], comment: string): string {
  const out = [`// ${comment}`, `module ${name} (`, '    input  wire clk,',
    `    input  wire [${aw - 1}:0] a,`, `    output reg  [${dw - 1}:0] q`, ');',
    '    always @(posedge clk) begin', '        case (a)'];
  const mask = (1n << BigInt(dw)) - 1n, digits = Math.floor((dw + 3) / 4);
  values.forEach((v, i) => {
    const hex = (BigInt(v) & mask).toString(16).toUpperCase().padStart(digits, '0');
    out.push(`            ${aw}'d${i}: q <= ${dw}'h${hex};`);
  });
  out.push(`            default: q <= ${dw}'h0;`, '        endcase', '    end', 'endmodule', '');
  return out.join('\n');
}

/** {cos, sin} twiddles of an n-point FFT, Q16, 18 bits each, packed as cos << 18 | sin. */
export function twiddles(n: number, count: number): number[] {
  const tw: number[] = [];
  for (let k = 0; k < count; k++) {
    const c = roundEven(Math.cos(2 * Math.PI * k / n) * 65536);
    const s = roundEven(Math.sin(2 * Math.PI * k / n) * 65536);
    tw.push((c & 0x3FFFF) * 2 ** 18 + (s & 0x3FFFF));
  }
  return tw;
}
