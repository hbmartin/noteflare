/** Text files imported whole, such as operator SQL that tests run exactly as written. */
declare module "*.sql?raw" {
  const text: string;
  export default text;
}
