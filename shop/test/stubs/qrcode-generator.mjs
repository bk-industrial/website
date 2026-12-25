// Stand-in for qrcode-generator: draws an empty square, enough for page tests.
export default function qrcode() {
  let data = "";
  return { addData(d) { data = d; }, make() {}, createSvgTag() { return `<svg data-qr="${data}" viewBox="0 0 1 1"></svg>`; } };
}
