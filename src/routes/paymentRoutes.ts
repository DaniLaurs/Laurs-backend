
import { Router } from "express";
import {
  connectMercadoPago,
  mercadoPagoCallback,
  createPayment,
  mercadoPagoWebhook,
} from "../controllers/paymentController";
import { authMiddleware } from "../middleware/authMiddleware";

const router = Router();

router.get("/connect", authMiddleware, connectMercadoPago);
router.get("/callback", mercadoPagoCallback);
router.post("/create", authMiddleware, createPayment);
router.post("/webhook", mercadoPagoWebhook);

export default router;
