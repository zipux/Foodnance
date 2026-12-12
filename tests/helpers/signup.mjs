// What an OWNER's sign-up must also send since migration 0069. The name is left
// to each test, because accepting renames the business to whatever is sent.
export const ownerAddress = (business_name) => ({
  business_name, street_address: '123 Main St', city: 'Vancouver', province: 'BC', postal_code: 'V5K 0A1',
});
