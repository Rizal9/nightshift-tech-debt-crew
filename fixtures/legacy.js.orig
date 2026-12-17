// Sample legacy module the night crew maintains. It intentionally carries
// the kind of small, safe-to-fix tech debt SonarQube flags every week.
var TAX_RATE = 0.11;

export function invoiceTotal(subtotal, member) {
  var total = subtotal + subtotal * TAX_RATE;
  if (member == true) {
    total = total * 0.9;
  }
  return Math.round(total);
}

export function labelFor(status) {
  if (status == "paid") return "Paid";
  if (status == "open") return "Open";
  return "Unknown";
}
