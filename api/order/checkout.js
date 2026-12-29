const handleRequest = require('../../server.js');

module.exports = async (req, res) => {
  req.endpoint = '/api/order/checkout';
  return handleRequest(req, res);
};
