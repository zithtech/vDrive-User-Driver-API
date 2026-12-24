import { DriverDocumentsRepository } from './driver-documents.repository';
import { DriverDocument, DocumentType, DocumentStatus } from './driver-documents.model';
import { logger } from '../../shared/logger';
import { query } from '../../shared/database';
import { DriverRepository } from './driver.repository';
import { DriverNotifications } from '../notifications/driver.notification';
import { DriverOnboardingStatus } from '../../enums/user.enums';
import { validateDocument } from '../../services/ocr.service';
import { EmailService } from '../email/email.service';

export class DriverDocumentsService {
  static async getDriverDocuments(driverId: string): Promise<DriverDocument[]> {
    logger.info(`Getting all documents for driver: ${driverId}`);
    return await DriverDocumentsRepository.findByDriverId(driverId);
  }

  static async getDocumentById(id: string): Promise<DriverDocument | null> {
    logger.info(`Getting document by ID: ${id}`);
    return await DriverDocumentsRepository.findById(id);
  }

  static async uploadDocument(
    driverId: string,
    documentType: DocumentType,
    documentUrl: any,
    docNum?: string
  ): Promise<DriverDocument> {
    logger.info(`Upserting document for driver: ${driverId}, type: ${documentType}`);
    const document = await DriverDocumentsRepository.upsert(driverId, documentType, documentUrl);

    // If driver provided document number directly, save it to the document record
    if (docNum) {
      try {
        await DriverDocumentsRepository.updateOCRData(document.id, {
          ocr_extracted_number: docNum,
          ocr_status: 'SKIPPED',
        });
      } catch (err: any) {
        logger.warn(`[DriverDocumentsService] Failed to set document number: ${err?.message}`);
      }
    }

    // --- OCR VALIDATION ---
    // Run AI validation on identity documents (skip selfie, police verification)
    try {
      // Resolve the image URL from the documentUrl object
      let imageUrlForOCR = '';
      if (typeof documentUrl === 'object' && documentUrl !== null) {
        imageUrlForOCR = documentUrl.front || documentUrl.url || documentUrl.back || '';
      } else if (typeof documentUrl === 'string') {
        imageUrlForOCR = documentUrl;
      }

      if (imageUrlForOCR) {
        const ocrResult = await validateDocument(imageUrlForOCR, documentType);

        // Save OCR data to the document record
        await DriverDocumentsRepository.updateOCRData(document.id, {
          ocr_extracted_number: ocrResult.extractedNumber || docNum,
          ocr_extracted_name: ocrResult.extractedName,
          ocr_extracted_expiry: ocrResult.extractedExpiry,
          ocr_status: ocrResult.ocrStatus,
          ocr_raw_text: ocrResult.rawText,
        });

        // If OCR validation failed, reject the document and throw error
        if (!ocrResult.isValid && ocrResult.errorCode) {
          await DriverDocumentsRepository.rejectWithReason(
            document.id,
            ocrResult.errorMessage || 'Document validation failed'
          );

          logger.warn(
            `[OCR] Document REJECTED for driver ${driverId}: ${ocrResult.errorCode} - ${ocrResult.errorMessage}`
          );

          throw {
            statusCode: 400,
            errorCode: ocrResult.errorCode,
            message: ocrResult.errorMessage,
            detectedDocumentType: ocrResult.detectedDocumentType,
          };
        }
      }
    } catch (ocrError: any) {
      // Re-throw OCR validation errors (our own 400 errors)
      if (ocrError?.statusCode === 400) {
        throw ocrError;
      }
      // Log but don't block on infrastructure errors
      logger.error(`[OCR] Non-blocking OCR error for ${documentType}: ${ocrError?.message}`);
    }

    // Sync overall KYC status immediately after upload
    await this.syncKYCStatus(driverId);

    return document;
  }


  static async submitDocuments(driverId: string): Promise<void> {
    logger.info(`Submitting documents for driver: ${driverId}`);
    /**
     * REDESIGN: ONBOARDING STATE MACHINE
     * Transition: ADDRESS_COMPLETED -> DOCS_SUBMITTED
     * Triggered when the driver explicitly submits all mandatory documents.
     */
    // Check if all mandatory documents are uploaded
    const allDocs = await DriverDocumentsRepository.findByDriverId(driverId);
    const mandatoryTypes: DocumentType[] = [
      DocumentType.AADHAAR_CARD,
      DocumentType.DRIVING_LICENSE,
      DocumentType.PAN_CARD,
      DocumentType.PROFILE_SELFIE,
    ];

    const hasAllMandatory = mandatoryTypes.every((type) =>
      allDocs.some(
        (d) =>
          d.document_type === type &&
          (d.status === DocumentStatus.VERIFIED || d.status === DocumentStatus.PENDING)
      )
    );

    if (!hasAllMandatory) {
      throw {
        statusCode: 400,
        message: 'Please upload all mandatory documents before submitting.',
      };
    }

    await query(
      `UPDATE drivers SET onboarding_status = $1, documents_submitted = true, updated_at = NOW() WHERE id = $2`,
      [DriverOnboardingStatus.DOCS_SUBMITTED, driverId]
    );
  }

  /**
   * Helper to sync overall driver KYC status based on current documents
   */
  public static async syncKYCStatus(driverId: string): Promise<void> {
    const allDocs = await DriverDocumentsRepository.findByDriverId(driverId);

    const mandatoryTypes: DocumentType[] = [
      DocumentType.AADHAAR_CARD,
      DocumentType.DRIVING_LICENSE,
      DocumentType.PAN_CARD,
      DocumentType.PROFILE_SELFIE,
    ];

    const mandatoryDocs = allDocs.filter((d) =>
      mandatoryTypes.includes(d.document_type as DocumentType)
    );

    const currentDriver = await DriverRepository.findById(driverId);
    const currentOnboarding = String(currentDriver?.onboarding_status || '').toUpperCase();
    const preKycStatuses = new Set([
      '',
      'PENDING',
      'PHONE_VERIFIED',
      'PROFILE_COMPLETED',
      'ADDRESS_COMPLETED',
      'DOCS_UPLOADING',
      'DOCS_SUBMITTED',
      'DOCS_REJECTED',
    ]);
    const completedStatuses = new Set(['ONBOARDING_COMPLETED', 'SUBSCRIPTION_ACTIVE', 'ACTIVE']);

    let overallStatus = 'pending';
    let onboardingStatusUpdate = null;

    const allVerified =
      mandatoryDocs.length === mandatoryTypes.length &&
      mandatoryDocs.every((d) => d.status === DocumentStatus.VERIFIED);
    const anyRejected = mandatoryDocs.some((d) => d.status === DocumentStatus.REJECTED);

    if (allVerified) {
      overallStatus = 'verified';
      // Only transition to DOCUMENTS_APPROVED when driver has not yet moved past Document Review
      if (preKycStatuses.has(currentOnboarding)) {
        onboardingStatusUpdate = DriverOnboardingStatus.DOCUMENTS_APPROVED;
      }
    } else if (anyRejected) {
      overallStatus = 'rejected';
      if (!completedStatuses.has(currentOnboarding)) {
        onboardingStatusUpdate = DriverOnboardingStatus.DOCS_REJECTED;
      }
    }

    const kycData = {
      overallStatus,
      verifiedAt: overallStatus === 'verified' ? new Date().toISOString() : null,
    };

    // ── SYNC PROFILE PHOTO ──
    // If we have a PROFILE_SELFIE, sync it to the main profile_pic_url field
    const selfieDoc = allDocs.find((d) => d.document_type === DocumentType.PROFILE_SELFIE);
    let selfieUrl = null;
    if (selfieDoc && selfieDoc.document_url) {
      const rawUrl = selfieDoc.document_url;
      if (typeof rawUrl === 'object') {
        selfieUrl = rawUrl.url || rawUrl.front || null;
      } else if (typeof rawUrl === 'string') {
        if (rawUrl.startsWith('{')) {
          try {
            const parsed = JSON.parse(rawUrl);
            selfieUrl = parsed.url || parsed.front || rawUrl;
          } catch (e) {
            selfieUrl = rawUrl;
          }
        } else {
          selfieUrl = rawUrl;
        }
      }
    }

    let sql = "UPDATE drivers SET kyc = COALESCE(kyc, '{}'::jsonb) || $1";
    const params: any[] = [JSON.stringify(kycData), driverId];

    if (onboardingStatusUpdate) {
      sql += `, onboarding_status = $3`;
      params.push(onboardingStatusUpdate);
    }

    if (selfieUrl) {
      sql += `, profile_pic_url = $${params.length + 1}`;
      params.push(selfieUrl);
    }

    sql += ', updated_at = NOW() WHERE id = $2';

    await query(sql, params);

    logger.info(
      `Driver ${driverId} KYC status synced to ${overallStatus} and onboarding status to ${onboardingStatusUpdate || 'unchanged'}`
    );

    // Send Notification on approval or rejection (final welcome email is sent after Driving Test completion)
    if (onboardingStatusUpdate) {
      try {
        const driver = await DriverRepository.findById(driverId);
        if (driver && driver.fcm_token) {
          if (onboardingStatusUpdate === DriverOnboardingStatus.DOCUMENTS_APPROVED) {
            await DriverNotifications.kycApproved(driver.fcm_token);
          } else if (onboardingStatusUpdate === DriverOnboardingStatus.DOCS_REJECTED) {
            const rejectedDocs = mandatoryDocs.filter((d) => d.status === DocumentStatus.REJECTED);
            const docNames = rejectedDocs
              .map((d) => d.document_type.replace(/_/g, ' ').toUpperCase())
              .join(', ');

            await DriverNotifications.kycRejected(driver.fcm_token, `Your ${docNames} was rejected. Please re-upload it with clear images.`);
          }
        }
      } catch (err: any) {
        logger.error(`Failed to send status update notification: ${err.message}`);
      }
    }
  }

  static async verifyDocument(
    id: string,
    status: DocumentStatus,
    remarks?: string,
    rejection_reason?: string
  ): Promise<DriverDocument | null> {
    logger.info(`Verifying document ${id} with status: ${status}`);
    const document = await DriverDocumentsRepository.updateStatus(
      id,
      status,
      remarks,
      rejection_reason
    );

    if (document) {
      // Notify driver for individual document verification
      try {
        const driver = await DriverRepository.findById(document.driver_id);
        if (driver && driver.fcm_token) {
          if (status === DocumentStatus.VERIFIED) {
            await DriverNotifications.documentApproved(driver.fcm_token, document.document_type);
          } else if (status === DocumentStatus.REJECTED) {
            await DriverNotifications.documentRejected(
              driver.fcm_token,
              document.document_type,
              rejection_reason || 'Image not clear'
            );
          }
        }
      } catch (err: any) {
        logger.error(`Failed to send document status notification: ${err.message}`);
      }

      // Sync overall KYC status for the driver
      await this.syncKYCStatus(document.driver_id);
    }

    return document;
  }

  static async deleteDocument(id: string): Promise<boolean> {
    logger.info(`Deleting document: ${id}`);
    return await DriverDocumentsRepository.delete(id);
  }
}
